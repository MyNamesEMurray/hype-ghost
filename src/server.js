import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { OBSWebSocket } from 'obs-websocket-js';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, statSync, existsSync, rmSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig, isPlainObject } from './config.js';
import { MODELS, messageCost } from './models.js';
import { resolveCast, GHOST_COLORS, ARCHETYPES, ACCENT_COLORS, GHOST_NAMES } from './cast.js';
import { ObsCapture } from './obs.js';
import { Brain } from './brain.js';
import { TwitchViewers, DecApi, isGameCategory } from './twitch.js';
import { TwitchChat } from './twitchchat.js';
import { TranscriptFeed } from './transcript.js';
import { collectTerms, buildMicCheckScript, deriveCorrections, wordErrorRate, compileCorrections, applyCorrections, buildInitialPrompt } from './speech.js';
import { LOCALVOCAL_PRESET } from './localvocal.js';
import { SapiTts } from './tts.js';
import { Voices, modelDirFor, KOKORO_VOICES, DEFAULT_KOKORO, ELEVEN_MODELS } from './voices.js';
import { GhostLoop } from './loop.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.join(here, '..');
// Shown on Settings → About. CI stamps package.json from the release tag
// at build time, so packaged apps report their real version.
const appVersion = (() => {
  try {
    return JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
})();

/**
 * Start the Hype Ghost server.
 *
 * @param {Object} [opts]
 * @param {string} [opts.configPath]     where the user's config.json lives (writable location)
 * @param {string} [opts.notesPath]      where rolling session notes persist
 * @param {string} [opts.publicDir]      static assets dir
 * @param {() => void} [opts.onConfigSaved]   setup/settings saved config (host should restart)
 * @param {() => void} [opts.onPauseChanged]  pause state changed (host should refresh tray)
 * @param {(err: Error) => void} [opts.onFatal]  unrecoverable server error (e.g. port in use)
 * @param {() => Promise<string|null>} [opts.pickFile]  native file dialog (desktop app only)
 * @param {() => Promise<{state: string, version?: string}>} [opts.checkUpdates]
 *   ask the host to check for a new release now (packaged desktop app only)
 * @param {{info: () => Object, pickFolder: () => Promise<string|null>, setDir: (dir: string|null) => string[]}} [opts.storage]
 *   data-folder card (desktop app only): current location, native folder dialog, migrate + repoint
 * @param {string[]} [opts.resetPaths]   extra files factory reset must delete (storage pointer, log, stale default-dir copies)
 * @returns {{ port: number, pause(): void, resume(): void, isPaused(): boolean }}
 */
export function startServer(opts = {}) {
  const configPath = opts.configPath ?? path.join(packageRoot, 'config.json');
  const notesPath = opts.notesPath ?? path.join(packageRoot, 'session-notes.txt');
  const publicDir = opts.publicDir ?? path.join(packageRoot, 'public');

  // ---------- config (defaults deep-merged from config.example.json) ----------
  const { config, warning } = loadConfig(configPath);
  if (warning) console.warn(`[config] ${warning}`);
  const port = config.port;

  // The cast: 1–4 simulated viewers, resolved from the 3.x `cast` roster (or
  // migrated from a 2.x bot/bot2 config). Each carries a stage color.
  const cast = resolveCast(config);
  const personas = cast.map((c) => ({ name: c.name, personality: c.personality }));
  const castColor = new Map(cast.map((c) => [c.name, c.hex]));

  const obs = new ObsCapture(config.obs.url, config.obs.password, config.obs.screenshotWidth);
  const twitch = new TwitchViewers(config.twitch);
  // Keyless fallback: with only a channel name (no dev-app credentials),
  // stream info + viewer count come from DecAPI instead of Helix.
  const decapi = new DecApi({ channel: config.twitch.channel, enabled: config.twitch.decapi !== false });
  // Helix wins when credentials are set; DecAPI otherwise; null = manual mode.
  const viewerSource = twitch.configured() ? twitch : decapi.configured() ? decapi : null;
  // Spoken cast messages: ElevenLabs / local Kokoro / Windows SAPI, all
  // synthesized here and played by the deck through an <audio> element (which,
  // unlike the browser's speechSynthesis, can pick an output device).
  const sapiTts = new SapiTts();
  const voices = new Voices(config, { modelDir: modelDirFor(configPath), sapi: sapiTts });
  const ttsState = () => ({
    enabled: config.app.tts === true,
    engine: voices.engine(), // resolved: elevenlabs | kokoro | windows
    sapi: sapiTts.available(),
    voice: config.app.ttsVoice,
    rate: config.app.ttsRate,
    outputDevice: config.app.ttsOutputDevice || '',
  });
  // UI font scale (Settings → App). Never below 1: text can grow, not shrink —
  // and the 🤖 AI badge inherits the same guarantee.
  const fontScale = () => Math.min(1.5, Math.max(1, Number(config.app.fontScale) || 1));
  // Proper nouns speech-to-text garbles worst — cast names, the Twitch channel,
  // plus anything the streamer added by hand. The mic check builds its reading
  // script from these, and the brain is told to recover near-misses of them.
  if (!isPlainObject(config.speech)) config.speech = { dropHallucinations: true, vocabulary: [], corrections: [] };
  // `game` is optional because this is called at startup (to build the brain's
  // cached prompt) before the game is known — callers that run later pass it,
  // so the transcriber and the mic check get the game title too, which is one
  // of the proper nouns speech-to-text fumbles hardest.
  const speechTerms = ({ game = '' } = {}) =>
    collectTerms({
      cast: personas,
      twitchChannel: config.twitch?.channel,
      game,
      vocabulary: config.speech.vocabulary,
    });
  const brain = new Brain({
    brain: config.brain,
    anthropic: config.anthropic,
    personas,
    language: config.bot.language,
    vocabulary: speechTerms(),
  });
  // "Brain is configured" gates the wizard redirect and preview mode: the
  // wizard can be finished without one (skip), and then the loop stays quiet.
  const brainReady = brain.ready();

  // ---------- state ----------
  const state = {
    paused: false,
    autoPaused: false,
    viewerOverride: 'auto', // 'auto' | 'solo' | 'viewers'
    realViewers: null,
    mode: 'solo',
    obsConnected: false,
    apiKeySet: brainReady,
    twitchConfigured: Boolean(viewerSource), // automatic viewer detection available
    botName: config.bot.name,
    personas: personas.map((p) => p.name),
    cast: cast.map((c) => ({ name: c.name, color: c.hex, colorKey: c.colorKey, archetype: c.archetype })),
    energy: Number.isFinite(config.energy) ? config.energy : 55,
    accent: config.theme?.accent || 'violet',
    chatPerMin: null, // real Twitch chat messages/min (null = not listening)
    nextMessageAt: null,
    busy: false,
    transcriptMode: config.transcript.mode,
    lastHeard: null,
    transcript2Mode: config.transcript2?.mode || 'off',
    lastHeardParty: null,
    streamInfo: null, // { title, game, source } — live game/title for ghost context
    costMeter: config.app.costMeter !== false,
    tts: ttsState(),
    uiLanguage: config.app.uiLanguage || 'en',
    fontScale: fontScale(),
    // cachedInputTokens is tracked separately from inputTokens (which is the
    // total): without the split there's no way to tell whether prompt caching
    // is engaging, and output-per-message is what reveals runaway thinking.
    usage: { messages: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, cost: 0, costKnown: true },
  };
  const history = []; // {id, author, role: 'bot'|'streamer', text, ts}
  const MAX_HISTORY = 40;
  const highlights = []; // {label, ts} — clip-worthy moments the cast flagged
  const MAX_HIGHLIGHTS = 40;

  // ---------- session persistence ----------
  // Saving config can relaunch the whole app, and moments are the recap's VOD
  // chapters — a mid-stream settings tweak must not wipe them (or the chat
  // log, cost meter, and session clock). Same freshness rule as session
  // notes: a file older than 6h is a previous stream, not this one.
  const sessionPath = opts.sessionPath ?? path.join(path.dirname(notesPath), 'session.json');
  let startedAt = Date.now();
  try {
    if (existsSync(sessionPath) && Date.now() - statSync(sessionPath).mtimeMs < 6 * 3600_000) {
      const saved = JSON.parse(readFileSync(sessionPath, 'utf8'));
      if (Number.isFinite(saved.startedAt)) startedAt = saved.startedAt;
      if (Array.isArray(saved.history)) history.push(...saved.history.slice(-MAX_HISTORY));
      if (Array.isArray(saved.highlights)) highlights.push(...saved.highlights.slice(-MAX_HIGHLIGHTS));
      if (saved.usage) Object.assign(state.usage, saved.usage);
      if (history.length || highlights.length) console.log('[session] restored chat + moments from a recent run.');
    }
  } catch {}
  state.startedAt = startedAt; // the deck's clock and moment timestamps key off this
  function saveSession() {
    try {
      writeFileSync(sessionPath, JSON.stringify({ startedAt, history, highlights, usage: state.usage }));
    } catch {}
  }

  function resolveMode() {
    if (state.viewerOverride === 'solo') return 'solo';
    if (state.viewerOverride === 'viewers') return 'viewers';
    // Active real chat is a stronger "hang back" signal than raw viewer
    // count — lurker-heavy streams keep their ghost.
    if (chatMonitor && chatMonitor.isActive()) return 'viewers';
    return state.realViewers && state.realViewers > 0 ? 'viewers' : 'solo';
  }

  // ---------- rolling session memory + long-term profile ----------
  let sessionNotes = '';
  try {
    if (existsSync(notesPath) && Date.now() - statSync(notesPath).mtimeMs < 6 * 3600_000) {
      sessionNotes = readFileSync(notesPath, 'utf8').trim();
      if (sessionNotes) console.log('[memory] restored session notes from a recent run.');
    }
  } catch {}
  // Cross-stream memory: never goes stale — "did you ever beat that boss
  // from Tuesday?" is the whole point.
  const profilePath = opts.profilePath ?? path.join(path.dirname(notesPath), 'profile.md');
  let profile = '';
  try {
    if (existsSync(profilePath)) {
      profile = readFileSync(profilePath, 'utf8').trim();
      if (profile) console.log('[memory] loaded cross-stream profile.');
    }
  } catch {}

  // Per-game visual primer: how to READ this game's screen (HUD, screen
  // states, where the streamer's overlay sits). Keyed by game name and kept
  // across streams — the layout of a game doesn't change between sessions, so
  // relearning it every night would be pure waste. Built incrementally by the
  // brain from screenshots it is already being shown; see loop.js.
  const gameInfoPath = opts.gameInfoPath ?? path.join(path.dirname(notesPath), 'game-notes.json');
  let gameInfo = {};
  try {
    if (existsSync(gameInfoPath)) {
      const parsed = JSON.parse(readFileSync(gameInfoPath, 'utf8'));
      if (isPlainObject(parsed)) gameInfo = parsed;
      const count = Object.keys(gameInfo).length;
      if (count) console.log(`[memory] loaded screen guides for ${count} game(s).`);
    }
  } catch {
    console.warn('[memory] game-notes.json unreadable — starting fresh.');
  }
  const gameKey = (name) => String(name ?? '').trim().toLowerCase();
  const currentGame = () => state.streamInfo?.game || '';
  // The category the guide may be keyed to — blank while the stream is under a
  // non-game category, so "Just Chatting" never accrues a guide blending every
  // game played beneath it. The cast is still told the category as usual; only
  // the guide is gated.
  const guideGame = () => (isGameCategory(currentGame(), config.memory?.gameInfoSkip) ? currentGame() : '');
  const readGameInfo = () => gameInfo[gameKey(guideGame())] || '';
  function writeGameInfo(game, text) {
    const key = gameKey(game);
    if (!key) return;
    const trimmed = String(text ?? '').trim();
    if (trimmed) gameInfo[key] = trimmed;
    else delete gameInfo[key];
    try {
      writeFileSync(gameInfoPath, JSON.stringify(gameInfo, null, 2) + '\n');
    } catch {}
  }

  // ---------- web server ----------
  const app = express();
  app.use(express.json());
  // Host allowlist: defends the localhost API (which holds secrets) against
  // DNS-rebinding pages that become "same-origin" with 127.0.0.1.
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  app.use((req, res, next) => {
    if (allowedHosts.has(req.headers.host)) return next();
    res.status(403).end('forbidden');
  });
  // Origin allowlist (shared with the websocket check below): browsers attach
  // Origin to cross-site POSTs, so a hostile page can't fire "simple" requests
  // (no JSON body, no preflight) at state-changing endpoints. No Origin
  // (curl, smoke test, Electron-internal) passes.
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    if (!origin || allowedOrigins.has(origin)) return next();
    res.status(403).end('forbidden');
  });
  // Atomic config write: a crash mid-write must never leave truncated JSON (it holds the API key).
  const writeConfigAtomic = (data) => {
    writeFileSync(`${configPath}.tmp`, data);
    renameSync(`${configPath}.tmp`, configPath);
  };
  app.use(express.static(publicDir));
  // First launch lands on the setup wizard instead of the dashboard — until
  // the wizard has been finished once. Finishing without a brain (the "just
  // looking" skip) still counts: the deck then runs in preview mode rather
  // than trapping the user in the wizard.
  app.get('/', (_req, res) => {
    if (!state.apiKeySet && config.app.setupComplete !== true) return res.redirect('/setup');
    res.sendFile(path.join(publicDir, 'dashboard.html'));
  });
  app.get('/overlay', (_req, res) => res.sendFile(path.join(publicDir, 'overlay.html')));
  app.get('/setup', (_req, res) => res.sendFile(path.join(publicDir, 'setup.html')));
  app.get('/settings', (_req, res) => res.sendFile(path.join(publicDir, 'settings.html')));

  // ---------- config API (localhost only; see Host allowlist above) ----------
  app.get('/api/config', (_req, res) => {
    // Never hand out secrets — the UI only needs to know one is saved.
    const redacted = {
      ...config,
      anthropic: { ...config.anthropic, apiKey: '' },
      brain: { ...config.brain, openaiApiKey: '' },
      twitch: { ...config.twitch, clientSecret: '' },
      elevenlabs: { ...config.elevenlabs, apiKey: '' },
    };
    res.json({
      config: redacted,
      configPath,
      version: appVersion,
      firstRun: !state.apiKeySet,
      apiKeySaved: Boolean(config.anthropic.apiKey),
      openaiKeySaved: Boolean(config.brain.openaiApiKey),
      twitchSecretSaved: Boolean(config.twitch.clientSecret),
      elevenlabsKeySaved: Boolean(config.elevenlabs?.apiKey),
      kokoroVoices: KOKORO_VOICES,
      kokoroDefaults: DEFAULT_KOKORO,
      ghostNames: GHOST_NAMES,
      elevenModels: ELEVEN_MODELS,
      models: MODELS,
      // The cast editor builds itself from these: the resolved roster (so 2.x
      // configs show their migrated ghosts), the color palette, and archetypes.
      cast: cast.map((c) => ({ name: c.name, personality: c.personality, color: c.colorKey, archetype: c.archetype, voice: c.voice })),
      palette: GHOST_COLORS,
      archetypes: ARCHETYPES,
      accents: ACCENT_COLORS,
      canRestart: Boolean(opts.onConfigSaved),
      // Absent when the app can't update itself (headless, or running from
      // source), so the button is hidden rather than offered and then refused.
      canCheckUpdates: Boolean(opts.checkUpdates),
    });
  });

  // Settings nothing captures at construction time can apply live — no app
  // relaunch mid-stream. Everything wired at startup (brain, cast, OBS,
  // transcripts, Twitch, port) still restarts.
  const HOT_PATHS = [
    'energy', 'talkingPoints', 'theme.', 'overlay.', 'moments.', 'memory.', 'stream.',
    'app.costMeter', 'app.uiLanguage', 'app.fontScale', 'app.autoPause', 'app.autoPauseMinutes', 'app.autoUpdate',
    'app.ttsVoice', 'app.ttsRate', 'app.ttsOutputDevice', 'app.ttsEngine', 'elevenlabs.', 'transcript.showInFeed',
    // The feeds read config.speech live, so accepting mic-check corrections
    // mid-stream applies to the very next line. (speech.vocabulary is not hot:
    // it is baked into the brain's cached system prompt at startup.)
    'speech.corrections', 'speech.dropHallucinations', 'speech.matchVocabulary',
    'cadence.soloSeconds', 'cadence.quietSeconds', 'cadence.jitter', 'cadence.burstChance',
    'cadence.lullChance', 'cadence.replyDelaySeconds', 'cadence.minVoiceReplyGapSeconds',
    'cadence.voiceReplyRequiresAddress', 'cadence.voiceReplyDelaySeconds',
    'cadence.voiceReplyWindowSeconds', 'cadence.voiceAnswerWindowSeconds',
    'cadence.minScreenshotGapSeconds', 'cadence.minPartyNudgeGapSeconds',
  ];
  const isHotPath = (p) => HOT_PATHS.some((h) => (h.endsWith('.') ? p.startsWith(h) : p === h));

  function deepEqual(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
    if (isPlainObject(a) && isPlainObject(b)) {
      const ka = Object.keys(a).filter((k) => a[k] !== undefined);
      const kb = Object.keys(b).filter((k) => b[k] !== undefined);
      return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
    }
    return false;
  }

  function changedPaths(a, b, prefix = '') {
    const paths = [];
    for (const key of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
      const va = a?.[key];
      const vb = b?.[key];
      const p = prefix ? `${prefix}.${key}` : key;
      if (isPlainObject(va) && isPlainObject(vb)) paths.push(...changedPaths(va, vb, p));
      else if (!deepEqual(va, vb)) paths.push(p);
    }
    return paths;
  }

  function deepAssign(target, src) {
    for (const [key, value] of Object.entries(src)) {
      if (isPlainObject(value) && isPlainObject(target[key])) deepAssign(target[key], value);
      else target[key] = value;
    }
  }

  function applyHotConfig(next) {
    deepAssign(config, next); // in place — the loop and pushMoment hold this same object
    state.accent = config.theme?.accent || 'violet';
    state.costMeter = config.app.costMeter !== false;
    state.uiLanguage = config.app.uiLanguage || 'en';
    state.fontScale = fontScale();
    state.tts = ttsState(); // engine/voice/rate/output device are hot; the on/off toggle is not
    voices.preload(); // switching to Kokoro live warms the model now, not on the next line
    broadcast({ type: 'config' }); // overlay clients re-fetch /api/overlay-config
    broadcastState();
    console.log('[config] saved — applied live, no restart needed.');
  }

  app.post('/api/config', (req, res) => {
    try {
      const next = req.body;
      if (!next || typeof next !== 'object' || !next.anthropic) {
        return res.status(400).json({ ok: false, error: 'invalid config payload' });
      }
      // Blank secrets in the payload mean "keep the saved one" (the UI never sees them).
      if (!next.anthropic.apiKey && config.anthropic.apiKey) {
        next.anthropic.apiKey = config.anthropic.apiKey;
      }
      if (next.brain && !next.brain.openaiApiKey && config.brain.openaiApiKey) {
        next.brain.openaiApiKey = config.brain.openaiApiKey;
      }
      if (next.twitch && !next.twitch.clientSecret && config.twitch.clientSecret) {
        next.twitch.clientSecret = config.twitch.clientSecret;
      }
      if (next.elevenlabs && !next.elevenlabs.apiKey && config.elevenlabs?.apiKey) {
        next.elevenlabs.apiKey = config.elevenlabs.apiKey;
      }
      writeConfigAtomic(JSON.stringify(next, null, 2) + '\n');
      if (changedPaths(config, next).every(isHotPath)) {
        applyHotConfig(next);
        return res.json({ ok: true, applied: true });
      }
      res.json({ ok: true, restarting: Boolean(opts.onConfigSaved) });
      // Give the response time to flush, then let the host app restart to apply.
      setTimeout(() => {
        if (opts.onConfigSaved) opts.onConfigSaved();
        else console.log('[config] saved — restart the server to apply.');
      }, 400);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Factory reset (Settings → About): delete every file the app has saved —
  // config (including the API key), session memory, chat history, and the
  // cross-stream profile — then relaunch into the setup wizard. The UI
  // confirms before calling; this endpoint is the point of no return.
  app.post('/api/factory-reset', (_req, res) => {
    try {
      for (const p of [configPath, notesPath, sessionPath, profilePath, gameInfoPath, micCheckPath, ...(opts.resetPaths ?? [])]) {
        try {
          rmSync(p, { force: true });
        } catch {}
      }
      console.log('[config] factory reset — all saved files deleted.');
      res.json({ ok: true, restarting: Boolean(opts.onConfigSaved) });
      setTimeout(() => {
        if (opts.onConfigSaved) opts.onConfigSaved();
        else console.log('[config] restart the server to finish the reset.');
      }, 400);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ---------- storage (Settings → About): where the data files live ----------
  // Moving the folder is desktop-only: the host (Electron) owns the native
  // folder dialog, the file migration, and the pointer — the server just
  // fronts it and relaunches, exactly like a config save.
  app.get('/api/storage', (_req, res) => {
    if (!opts.storage) {
      return res.json({ supported: false, dir: path.dirname(configPath) });
    }
    res.json({ supported: true, ...opts.storage.info() });
  });

  app.post('/api/storage/move', async (req, res) => {
    if (!opts.storage || !opts.onConfigSaved) {
      return res.json({ ok: false, error: 'Moving the data folder is only available in the desktop app.' });
    }
    try {
      // reset: back to the default location; otherwise ask for a folder.
      let dir = null;
      if (!req.body?.reset) {
        dir = await opts.storage.pickFolder();
        if (!dir) return res.json({ ok: false, cancelled: true });
      }
      const copied = opts.storage.setDir(dir);
      console.log(`[storage] data folder ${dir ? 'moved to ' + dir : 'reset to default'} (${copied.length} file(s) copied).`);
      res.json({ ok: true, copied, restarting: true });
      setTimeout(() => opts.onConfigSaved(), 400);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/test-key', async (req, res) => {
    try {
      if (req.body.provider === 'openai') {
        // Cheap reachability + model-list check for Ollama/LM Studio/etc.
        const base = String(req.body.baseUrl || config.brain.openaiBaseUrl).replace(/\/+$/, '');
        const key = String(req.body.apiKey || '') || config.brain.openaiApiKey;
        const r = await fetch(`${base}/models`, {
          headers: key ? { Authorization: `Bearer ${key}` } : {},
          signal: AbortSignal.timeout(10_000), // Node fetch never times out on its own
        });
        if (!r.ok) throw new Error(`${base} returned ${r.status}`);
        const data = await r.json().catch(() => null);
        const wanted = String(req.body.model || config.brain.openaiModel);
        const ids = data?.data?.map((m) => m.id) ?? [];
        const found = !ids.length || ids.some((id) => id === wanted || id.startsWith(wanted));
        return res.json({
          ok: true,
          note: found ? undefined : `endpoint reachable, but model "${wanted}" was not in its list`,
        });
      }
      // Blank key tests the saved one (Settings shows the key only as "saved").
      const key = String(req.body.apiKey || '') || config.anthropic.apiKey;
      const client = new Anthropic({ apiKey: key });
      await client.messages.create({
        model: String(req.body.model || config.anthropic.model),
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      });
      res.json({ ok: true });
    } catch (err) {
      res.json({ ok: false, error: err.message });
    }
  });

  // Overlay reads only what it needs — never the full config (which holds secrets).
  app.get('/api/overlay-config', (_req, res) => {
    res.json({ overlay: config.overlay, personas: state.personas, cast: state.cast, accent: state.accent, accents: ACCENT_COLORS });
  });

  // Post-stream recap: session notes + timestamped chat log as markdown.
  app.get('/api/recap', (_req, res) => {
    const started = new Date(startedAt);
    const mins = Math.round((Date.now() - startedAt) / 60000);
    const fmt = (ts) => {
      const m = Math.floor((ts - startedAt) / 60000);
      return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    };
    const lines = [
      `# Stream recap — ${started.toLocaleDateString()} ${started.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      '',
      `Session: ${mins} min · ${state.usage.messages} ghost messages` +
        (state.costMeter && state.usage.costKnown ? ` · $${state.usage.cost.toFixed(3)}` : ''),
      '',
      '## Session notes',
      '',
      sessionNotes || '_(none yet)_',
      '',
      '## Moments (VOD chapters)',
      '',
      ...(highlights.length
        ? highlights.map((m) => `- \`${fmt(m.ts)}\` ${m.label}`)
        : ['_(no clip-worthy moments flagged this session)_']),
      '',
      '## Chat log',
      '',
      ...history.map((m) => `- \`${fmt(m.ts)}\` **${m.author}**: ${m.text}`),
      '',
      '_Generated by Hype Ghost — all "viewer" messages are simulated AI._',
    ];
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="hype-ghost-recap-${started.toISOString().slice(0, 10)}.md"`);
    res.send(lines.join('\n'));
  });

  // ---------- TTS (spoken cast messages) ----------
  // Voice catalog for one engine. POST so an unsaved ElevenLabs key typed in
  // Settings never travels in a URL (blank = use the saved one).
  app.post('/api/tts/voices', async (req, res) => {
    try {
      const engine = String(req.body?.engine || voices.engine());
      res.json({ ok: true, engine, voices: await voices.listVoices(engine, { apiKey: String(req.body?.apiKey || '') }) });
    } catch (err) {
      res.json({ ok: false, error: err.message, voices: [] });
    }
  });

  // Kokoro's first use downloads its model; Settings polls this for progress.
  app.get('/api/tts/status', (_req, res) => res.json({ engine: voices.engine(), kokoro: voices.kokoroStatus }));

  // Audio for one line. `author` picks that ghost's voice; engine/voice/rate/
  // apiKey overrides let Settings preview unsaved picks.
  app.post('/api/tts/speak', async (req, res) => {
    const b = req.body || {};
    const index = cast.findIndex((c) => c.name === b.author);
    const out = await voices.synthesize(String(b.text || ''), {
      ghost: index >= 0 ? cast[index] : undefined,
      index: index >= 0 ? index : Math.max(0, Math.floor(Number(b.index)) || 0), // unsaved ghosts: their slot
      engine: b.engine ? String(b.engine) : undefined,
      voice: b.voice ? String(b.voice) : undefined,
      rate: b.rate,
      apiKey: b.apiKey ? String(b.apiKey) : undefined,
    });
    if (!out) return res.status(500).json({ ok: false, error: 'Speech synthesis failed.' });
    res.setHeader('Content-Type', out.type);
    res.setHeader('X-Voice-Engine', out.engine); // lets Settings say when it fell back
    res.send(out.audio);
  });

  app.post('/api/test-obs', async (req, res) => {
    const probe = new OBSWebSocket();
    try {
      await probe.connect(String(req.body.url || config.obs.url), req.body.password || undefined);
      const { currentProgramSceneName } = await probe.call('GetCurrentProgramScene');
      res.json({ ok: true, scene: currentProgramSceneName });
    } catch (err) {
      res.json({ ok: false, error: err.message });
    } finally {
      try {
        await probe.disconnect();
      } catch {}
    }
  });

  // With url/password in the body (the setup wizard, before anything is saved)
  // a one-off connection does the install, exactly as /api/test-obs probes.
  app.post('/api/install-overlay', async (req, res) => {
    const probe = req.body?.url ? new ObsCapture(String(req.body.url), req.body.password || undefined) : null;
    try {
      const result = await (probe || obs).installOverlay(`http://localhost:${port}/overlay`);
      if (!probe) state.obsConnected = obs.connected;
      res.json({ ok: true, ...result });
    } catch (err) {
      res.json({
        ok: false,
        error: 'Could not reach OBS — is it running with the WebSocket server enabled? (' + err.message + ')',
      });
    } finally {
      if (probe) probe.obs.disconnect().catch(() => {});
    }
  });

  // ---------- check for updates now (Settings → App) ----------
  // The host owns the updater; the server only relays the answer, so there is
  // no second update path to keep in step with the automatic one. States:
  // "downloaded" (waiting on a restart), "downloading", "current",
  // "starting" (updater not wired yet), or an error message.
  app.post('/api/update/check', async (_req, res) => {
    if (!opts.checkUpdates) {
      return res.json({ ok: false, error: 'Updates apply to the installed app — this one is running from source.' });
    }
    try {
      const result = (await opts.checkUpdates()) || {};
      res.json({ ok: true, state: result.state || 'current', version: result.version || null });
    } catch (err) {
      // A failed check is usually no network or a GitHub hiccup, and it must
      // not look like "you're up to date".
      res.json({ ok: false, error: err.message });
    }
  });

  app.post('/api/pick-file', async (_req, res) => {
    if (!opts.pickFile) {
      return res.json({ ok: false, error: 'File browsing is only available in the desktop app — paste the path instead.' });
    }
    try {
      const picked = await opts.pickFile();
      res.json({ ok: true, path: picked });
    } catch (err) {
      res.json({ ok: false, error: err.message });
    }
  });

  // ---------- fix a mishear from the deck feed ----------
  // The streamer sees a 🎙 line go by wrong, retypes it, and the words that
  // changed become permanent corrections — applied to the very next line,
  // since the feeds read config.speech live. This is where the correction map
  // actually grows: the mic check covers the names we can predict, this covers
  // everything real gameplay throws at it.
  app.post('/api/speech/correct', (req, res) => {
    const heard = String(req.body?.heard ?? '').trim();
    const corrected = String(req.body?.corrected ?? '').trim();
    if (!heard || !corrected) return res.json({ ok: false, error: 'nothing to compare' });
    if (heard === corrected) return res.json({ ok: true, added: [] });

    // The streamer is authoritative here, so neither the tracked-term gate nor
    // the look-alike gate applies — they are telling us, not guessing.
    const fixes = deriveCorrections(corrected, heard, [], { requireTerm: false, minSimilarity: 0 });
    const existing = Array.isArray(config.speech.corrections) ? config.speech.corrections : [];
    const seen = new Set(existing.map((c) => String(c?.from ?? '').toLowerCase()));
    const added = fixes.filter((f) => !seen.has(f.from.toLowerCase()));
    if (!added.length) return res.json({ ok: true, added: [] });

    // Replace the array rather than mutating it, so TranscriptFeed's compiled
    // cache (keyed on array identity) rebuilds on the next line.
    config.speech.corrections = [...existing, ...added];
    try {
      writeConfigAtomic(JSON.stringify(config, null, 2) + '\n');
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
    console.log('[speech] learned ' + added.map((f) => `"${f.from}" → "${f.to}"`).join(', '));
    res.json({ ok: true, added });
  });

  // ---------- game screen guide (Settings → Stream) ----------
  // Visible and editable on purpose: a wrong primer is worse than none, since
  // it gets asserted as truth on every message until something corrects it.
  app.get('/api/gameinfo', (req, res) => {
    // ?game= reads a specific saved guide, so one written on a past stream can
    // still be reviewed and corrected while playing something else.
    const asked = String(req.query.game || '').trim();
    const game = asked || guideGame();
    const skipped = Boolean(currentGame()) && !isGameCategory(currentGame(), config.memory?.gameInfoSkip);
    res.json({
      game,
      current: currentGame(),
      skipped: skipped ? currentGame() : '',
      text: gameInfo[gameKey(game)] || '',
      games: Object.keys(gameInfo).sort(),
      enabled: config.memory?.enabled !== false,
    });
  });

  app.post('/api/gameinfo', (req, res) => {
    const game = String(req.body?.game || guideGame()).trim();
    if (!game) {
      const skipped = currentGame();
      return res.json({
        ok: false,
        error: skipped
          ? `"${skipped}" isn't a single game, so no screen guide is kept for it (memory.gameInfoSkip). Set a game category to start one.`
          : 'No game detected yet — set a Twitch category, or turn on "detect game from OBS" above.',
      });
    }
    // Refuse a hand-written guide for a skipped category too: it could never be
    // read back, so accepting it would just look broken.
    if (!isGameCategory(game, config.memory?.gameInfoSkip)) {
      return res.json({ ok: false, error: `"${game}" is on the skip list (memory.gameInfoSkip), so a guide for it would never be used.` });
    }
    writeGameInfo(game, String(req.body?.text ?? '').slice(0, 1200));
    res.json({ ok: true, game, text: gameInfo[gameKey(game)] || '' });
  });

  // ---------- LocalVocal tuning + voice health (Settings → Voice) ----------
  // We already know the names this install cares about, and Whisper takes an
  // initial prompt that biases its decoder toward them. Generating it here
  // means the streamer pastes one line instead of guessing at vocabulary, and
  // the mic check can then price the difference in word error rate.
  app.get('/api/voice/tuning', (_req, res) => {
    const terms = speechTerms({ game: guideGame() });
    res.json({
      ok: true,
      terms,
      prompt: buildInitialPrompt({ terms, language: config.bot?.language }),
      preset: LOCALVOCAL_PRESET,
    });
  });

  // What the transcript itself says about the setup that produced it. Reported
  // rather than acted on: every diagnosis is inferential, and silently changing
  // behaviour on a guess would be worse than naming the setting and stopping.
  app.get('/api/voice/health', (_req, res) => {
    if (config.transcript.mode === 'off') {
      return res.json({ ok: false, error: 'Voice awareness is off — turn it on above (and save) first.' });
    }
    const report = transcriptFeed.health.report();
    res.json({ ok: true, ...report, engine: transcriptFeed.engine?.status() ?? null });
  });

  // ---------- mic check (Settings → Voice) ----------
  // Hand the streamer a short script, listen to what LocalVocal makes of it,
  // and align the two. Because the reference text is known, the result is a
  // measurement (word error rate) plus evidence-based correction candidates —
  // no model is trained or touched, and the audio path is the live one, so
  // what it measures is exactly what the cast will hear all stream.
  let micCheck = null; // {script, terms, heard[], startedAt}
  const MIC_CHECK_MAX_MS = 5 * 60 * 1000;

  // Results are kept so a re-run answers "did that LocalVocal change help?"
  // with a number instead of a feeling. Small and append-only.
  const MIC_CHECK_HISTORY = 10;
  const micCheckPath = opts.micCheckPath ?? path.join(path.dirname(notesPath), 'miccheck.json');
  let micHistory = [];
  try {
    if (existsSync(micCheckPath)) {
      const parsed = JSON.parse(readFileSync(micCheckPath, 'utf8'));
      if (Array.isArray(parsed)) micHistory = parsed.slice(-MIC_CHECK_HISTORY);
    }
  } catch {
    console.warn('[miccheck] history unreadable — starting fresh.');
  }
  function recordMicCheck(entry) {
    micHistory = [...micHistory, entry].slice(-MIC_CHECK_HISTORY);
    try {
      writeFileSync(micCheckPath, JSON.stringify(micHistory, null, 2) + '\n');
    } catch {}
  }

  app.get('/api/miccheck/history', (_req, res) => res.json({ history: micHistory }));

  // Self-expiring: a check abandoned by closing the settings page must not keep
  // suppressing voice replies (below) for the rest of the session.
  function activeMicCheck() {
    if (micCheck && Date.now() - micCheck.startedAt > MIC_CHECK_MAX_MS) micCheck = null;
    return micCheck;
  }

  app.post('/api/miccheck/start', (_req, res) => {
    if (config.transcript.mode === 'off') {
      return res.json({ ok: false, error: 'Turn on voice awareness above (and save) before running a mic check.' });
    }
    const terms = speechTerms({ game: guideGame() });
    const { lines, terms: covered } = buildMicCheckScript({ terms });
    micCheck = { script: lines, terms: covered, heard: [], startedAt: Date.now() };
    res.json({ ok: true, script: lines, terms: covered });
  });

  app.get('/api/miccheck/progress', (_req, res) => {
    const check = activeMicCheck();
    res.json({ active: Boolean(check), heard: check ? check.heard : [] });
  });

  app.post('/api/miccheck/cancel', (_req, res) => {
    micCheck = null;
    res.json({ ok: true });
  });

  app.post('/api/miccheck/finish', (_req, res) => {
    const check = activeMicCheck();
    if (!check) return res.json({ ok: false, error: 'No mic check is running — start one first.' });
    const { script, terms, heard } = check;
    micCheck = null;
    const reference = script.join(' ');
    const transcribed = heard.join(' ');
    if (!transcribed.trim()) {
      return res.json({
        ok: false,
        error: 'Nothing came through. Check that OBS is running with the LocalVocal filter on your mic, and that the file/text source above is the one it writes to.',
      });
    }
    const suggestions = deriveCorrections(reference, transcribed, terms);
    // What the same reading would have scored with these corrections in place —
    // so the streamer can see whether accepting them is actually worth it.
    const projected = applyCorrections(transcribed, compileCorrections(suggestions));
    const wer = wordErrorRate(reference, transcribed);
    // Captured before the new entry lands, so the UI can say "was X% last time".
    const previous = micHistory.length ? micHistory[micHistory.length - 1] : null;
    recordMicCheck({ ts: Date.now(), wer, model: config.transcript.mode });
    res.json({
      ok: true,
      reference,
      heard: transcribed,
      wer,
      projectedWer: wordErrorRate(reference, projected),
      suggestions,
      previous,
      history: micHistory,
    });
  });

  const httpServer = createServer(app);
  const wss = new WebSocketServer({ server: httpServer });

  function broadcast(msg) {
    const payload = JSON.stringify(msg);
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(payload);
    }
  }

  function pushMessage(role, author, text) {
    const msg = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), role, author, text, ts: Date.now() };
    if (role === 'bot') {
      msg.p = Math.max(0, state.personas.indexOf(author)); // persona index (kept for back-compat)
      msg.color = castColor.get(author) || cast[0]?.hex; // stage color for this ghost
    }
    history.push(msg);
    if (history.length > MAX_HISTORY) history.shift();
    broadcast({ type: 'chat', msg });
    saveSession();
    return msg;
  }

  function pushMoment(label) {
    const moment = { label: String(label).slice(0, 60), ts: Date.now() };
    highlights.push(moment);
    if (highlights.length > MAX_HIGHLIGHTS) highlights.shift();
    broadcast({ type: 'moment', moment });
    console.log('[moment]', moment.label);
    // Moment clipping: if OBS is running a replay buffer, the ✨ becomes an
    // actual clip on disk. Best-effort — a no-op when the buffer is off.
    if (config.moments?.saveReplay !== false) {
      obs.saveReplay().then((saved) => {
        if (saved) console.log('[moment] OBS replay buffer saved.');
      });
    }
    saveSession();
    return moment;
  }

  function broadcastState() {
    state.mode = resolveMode();
    state.obsConnected = obs.connected;
    Object.assign(state, loop.snapshot());
    broadcast({ type: 'state', state });
  }

  // ---------- mic transcript (LocalVocal OBS plugin) ----------
  const transcriptFeed = new TranscriptFeed({
    ...config.transcript,
    windowSeconds: config.cadence.transcriptWindowSeconds,
    speech: config.speech,
    // A function, not a list: the game is detected mid-stream, and it is one of
    // the proper nouns a transcriber mangles hardest.
    terms: () => speechTerms({ game: guideGame() }),
    obs,
    onSpeech: (line) => {
      const check = activeMicCheck();
      if (check) check.heard.push(line);
      state.lastHeard = { text: line, ts: Date.now() };
      // Deck-only echo of what was transcribed, so mishears are visible the
      // moment they happen. Never enters `history` (the brain already gets
      // the transcript window separately) and never reaches the overlay
      // (its client ignores the type). Read live — the toggle hot-applies.
      if (config.transcript.showInFeed !== false) {
        broadcast({ type: 'heard', heard: { channel: 'mic', text: line, ts: Date.now() } });
      }
      broadcastState();
      // Reading the mic-check script is talking *at* the app, not to chat —
      // replying to it would cost a generation and drown out the check.
      if (!check) loop.onSpeech(line);
    },
  });

  // ---------- party transcript (a SECOND LocalVocal channel for co-op audio) ----------
  // A separate audio device (Discord/party/co-op) transcribed by its own LocalVocal
  // filter. Unlike the streamer's mic, this is OTHER people — it never triggers a
  // "the streamer answered me" reply; it's ambient context the cast can acknowledge.
  const partyFeed = new TranscriptFeed({
    ...config.transcript2,
    windowSeconds: config.cadence.transcriptWindowSeconds,
    speech: config.speech,
    terms: () => speechTerms({ game: guideGame() }),
    obs,
    onSpeech: (line) => {
      state.lastHeardParty = { text: line, ts: Date.now() };
      // Same deck-only echo as the mic channel, labeled as "other people".
      if (config.transcript.showInFeed !== false) {
        broadcast({
          type: 'heard',
          heard: { channel: 'party', label: config.transcript2?.label || 'Party', text: line, ts: Date.now() },
        });
      }
      broadcastState();
      loop.onPartySpeech();
    },
  });

  // Voice configured but nothing has EVER arrived is almost always a wrong
  // file path or a missing LocalVocal filter — and it looks exactly like the
  // cast ignoring you, so say it out loud. Deliberately gated on "nothing
  // ever", not "nothing lately": a streamer who simply hasn't talked yet is
  // not a misconfiguration, and a false alarm here would be noise every stream.
  const SILENT_WARN_MS = opts.silentWarnMs ?? 10 * 60_000; // overridable so tests don't wait 10 minutes
  if (config.transcript.mode !== 'off') {
    const startedAt = Date.now();
    const silentCheck = setInterval(() => {
      if (transcriptFeed.lastHeardAt) return clearInterval(silentCheck);
      if (!obs.connected || Date.now() - startedAt < SILENT_WARN_MS) return;
      clearInterval(silentCheck);
      const where = config.transcript.mode === 'file'
        ? `the file it writes to (currently ${config.transcript.file || 'not set'})`
        : `the text source it writes to (currently "${config.transcript.textSource || 'not set'}")`;
      const text = `Voice awareness is on, but nothing has come through in 10 minutes. Check that OBS has the LocalVocal filter on your mic source, and that Settings → Voice points at ${where}.`;
      broadcast({ type: 'system', text });
      console.warn('[transcript] ' + text);
    }, Math.min(60_000, SILENT_WARN_MS));
    silentCheck.unref?.();
  }

  // ---------- the ghost ----------
  const loop = new GhostLoop({
    config,
    brain,
    obs,
    transcriptFeed,
    partyFeed,
    castNames: personas.map((p) => p.name),
    hooks: {
      getMode: resolveMode,
      getStreamInfo: () => state.streamInfo,
      getHistory: () => history,
      onMessage: (speaker, text) => pushMessage('bot', speaker || state.botName, text),
      onSystem: (text) => broadcast({ type: 'system', text }),
      onState: () => {
        broadcastState();
        if (opts.onPauseChanged) opts.onPauseChanged();
      },
      getNotes: () => sessionNotes,
      setNotes: (notes) => {
        sessionNotes = notes;
        try {
          writeFileSync(notesPath, sessionNotes + '\n');
        } catch {}
        console.log('[memory] session notes updated:', sessionNotes.replace(/\s+/g, ' ').slice(0, 100) + '…');
      },
      onMoment: (label) => pushMoment(label),
      getGameInfo: readGameInfo,
      // Asked before spending output tokens on a guide the server would refuse
      // to store — no game detected, or a category that isn't one game.
      canLearnGame: () => Boolean(guideGame()),
      setGameInfo: (next) => {
        const game = guideGame();
        if (!game) return; // nothing to key it to; don't write an orphan entry
        writeGameInfo(game, next);
        console.log(`[memory] screen guide updated for "${game}".`);
      },
      getProfile: () => profile,
      setProfile: (next) => {
        profile = next;
        try {
          writeFileSync(profilePath, profile + '\n');
        } catch {}
        console.log('[memory] cross-stream profile updated.');
      },
      addUsage: (usage) => {
        const cost = messageCost(config.anthropic.model, usage);
        state.usage.messages++;
        state.usage.inputTokens +=
          (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
        state.usage.cachedInputTokens += usage.cache_read_input_tokens || 0;
        state.usage.outputTokens += usage.output_tokens || 0;
        if (cost === null) state.usage.costKnown = false;
        else state.usage.cost += cost;
        saveSession();
      },
    },
  });

  // ---------- websocket: dashboard + overlay clients ----------
  wss.on('connection', (ws, req) => {
    // Origin allowlist: browsers always send Origin on ws handshakes, so this
    // blocks any webpage from reading chat/mic-transcript state or injecting
    // messages, while keeping non-browser clients (no Origin) usable.
    const origin = req.headers.origin;
    const originOk = !origin || allowedOrigins.has(origin);
    if (!originOk) {
      ws.close();
      return;
    }
    ws.send(JSON.stringify({ type: 'init', state, history, highlights, accents: ACCENT_COLORS }));
    ws.on('message', (raw) => {
      let cmd;
      try {
        cmd = JSON.parse(raw);
      } catch {
        return;
      }
      switch (cmd.type) {
        case 'streamer_message': {
          const text = String(cmd.text || '').trim();
          if (!text) return;
          pushMessage('streamer', 'Streamer', text);
          loop.onStreamerMessage();
          break;
        }
        case 'pause':
          loop.pause();
          break;
        case 'resume':
          loop.resume();
          break;
        case 'nudge':
          loop.nudge();
          break;
        case 'set_energy':
          loop.setEnergy(cmd.value);
          state.energy = loop.energy;
          broadcastState();
          break;
        case 'override_viewers':
          if (['auto', 'solo', 'viewers'].includes(cmd.value)) {
            state.viewerOverride = cmd.value;
            loop.scheduleNext();
          }
          break;
      }
    });
  });

  // ---------- twitch chat awareness (read-only, anonymous) ----------
  let chatMonitor = null;
  if (config.twitch.channel && config.twitch.chatAwareness !== false) {
    const updateChatActivity = (perMin) => {
      const prevMode = state.mode;
      state.chatPerMin = Math.round(perMin * 10) / 10;
      if (resolveMode() !== prevMode) loop.scheduleNext();
      else broadcastState();
    };
    chatMonitor = new TwitchChat({ channel: config.twitch.channel, onActivity: updateChatActivity });
    chatMonitor.start();
    // onActivity only fires on new messages, so once chat goes quiet the
    // deck's chat orb would freeze at its last reading — let the decay show.
    // (Mode resolution is unaffected: resolveMode() asks isActive() live.)
    setInterval(() => {
      if (state.chatPerMin === null) return; // nothing heard yet — orb stays hidden
      const perMin = chatMonitor.perMinute();
      if (Math.round(perMin * 10) / 10 !== state.chatPerMin) updateChatActivity(perMin);
    }, 30_000);
  }

  // ---------- twitch viewer polling (Helix, or keyless DecAPI) ----------
  if (viewerSource) {
    const poll = async () => {
      const count = await viewerSource.getViewerCount();
      if (count !== null) {
        const prevMode = resolveMode();
        state.realViewers = count;
        const newMode = resolveMode();
        if (prevMode !== newMode) {
          console.log(`[twitch] mode change: ${prevMode} -> ${newMode} (${count} viewers)`);
          loop.scheduleNext();
        } else {
          broadcastState();
        }
      }
    };
    poll();
    setInterval(poll, config.cadence.viewerPollSeconds * 1000);
    console.log(`[twitch] viewer detection via ${viewerSource === twitch ? 'Helix (app credentials)' : 'DecAPI (keyless)'}.`);
  } else {
    console.log('[twitch] no channel configured — use the Solo/Viewers mode on the dashboard.');
  }

  // ---------- live stream info (game + title) for ghost context ----------
  // Twitch is the source of truth for title + category; OBS's Game/Window
  // Capture provides a game fallback when Twitch isn't configured (or has no
  // category set). The result feeds every generation so the cast always knows
  // what's actually being played.
  async function refreshStreamInfo() {
    // Read the flags live — stream.* is hot-applied from Settings without a restart.
    const autoInfo = config.stream?.autoInfo !== false;
    const gameFromObs = config.stream?.gameFromObs !== false;
    let title = '';
    let game = '';
    let source = null;
    // Same tiering as viewer polling: Helix if credentialed, else DecAPI.
    const infoSource = twitch.configured() ? twitch : decapi.configured() ? decapi : null;
    if (autoInfo && infoSource) {
      const info = await infoSource.getChannelInfo();
      if (info) {
        title = info.title || '';
        game = info.game || '';
        source = 'twitch';
      }
    }
    if (!game && gameFromObs) {
      const hint = await obs.getGameHint();
      if (hint) {
        game = hint;
        source = source || 'obs';
      }
    }
    const next = title || game ? { title, game, source } : null;
    if (JSON.stringify(next) !== JSON.stringify(state.streamInfo)) {
      state.streamInfo = next;
      // A new game means new proper nouns, so re-bias the decoder that will be
      // asked to hear them. Only the local engine can take the hint live; the
      // plugin modes get theirs from Settings → Voice.
      transcriptFeed.syncPrompt();
      if (next) console.log(`[stream] ${next.game || '(no game)'}${next.title ? ' — "' + next.title + '"' : ''} (${next.source})`);
      broadcastState();
    }
  }
  refreshStreamInfo();
  // Title/category change rarely — a relaxed poll keeps it fresh without cost.
  // Always registered (it's a no-op network-wise with both flags off) so a
  // hot-applied enable starts working without a restart.
  setInterval(refreshStreamInfo, Math.max(60, config.cadence.viewerPollSeconds) * 1000 * 1.5);

  // ---------- mic transcript polling ----------
  if (state.transcriptMode !== 'off') {
    transcriptFeed.start();
  } else {
    console.log('[transcript] off — enable voice awareness in Settings → Voice to let the ghost hear you.');
  }
  if (state.transcript2Mode !== 'off') {
    partyFeed.start();
    console.log('[transcript] party channel on — a second LocalVocal source is being read for co-op audio.');
  }

  // ---------- start ----------
  // listen() failures (port in use) arrive async via 'error' — without this
  // handler they'd bypass the caller's try/catch and hard-crash the app.
  httpServer.on('error', (err) => {
    const friendly =
      err.code === 'EADDRINUSE'
        ? `Port ${port} is already in use — is Hype Ghost already running?`
        : `Server error: ${err.message}`;
    if (opts.onFatal) opts.onFatal(new Error(friendly));
    else {
      console.error(friendly);
      process.exit(1);
    }
  });
  // 127.0.0.1 only: the config API holds secrets — never listen on the LAN.
  // OBS's browser source runs on this machine anyway.
  httpServer.listen(port, '127.0.0.1', () => {
    console.log('');
    console.log(`  Hype Ghost is running (local only)`);
    console.log(`  Dashboard (your chat window): http://localhost:${port}/`);
    console.log(`  OBS Browser Source overlay:   http://localhost:${port}/overlay`);
    console.log('');
    voices.preload(); // a local voice model loads in the background, not on the first line
    if (!state.apiKeySet) {
      console.warn(
        config.app.setupComplete === true
          ? '  ⚠ Preview mode — no brain configured, the cast stays quiet. Add a Claude API key or a local model in Settings → Brain.'
          : '  ⚠ No brain configured — open the dashboard to run the setup wizard.'
      );
    }
    loop.start();
  });

  return {
    port,
    pause: () => loop.pause(),
    resume: () => loop.resume(),
    isPaused: () => loop.isPaused(),
  };
}
