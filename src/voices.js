import path from 'node:path';

/**
 * Realistic per-ghost voices. Three engines behind one `synthesize()`:
 *
 * - **elevenlabs** — cloud, the most human-sounding; needs an API key and is
 *   billed per character by ElevenLabs. Only the message text is sent.
 * - **kokoro** — Kokoro-82M, a neural model run locally (onnxruntime). Free and
 *   offline after a one-time ~90 MB model download into the data folder.
 *   Loaded lazily, so it costs nothing until a ghost actually speaks.
 * - **windows** — the legacy SAPI voices (src/tts.js), kept as a choice and as
 *   the last-resort fallback when the chosen engine fails mid-stream.
 *
 * `auto` picks ElevenLabs when a key is saved, Kokoro otherwise.
 */

export const ENGINES = ['auto', 'elevenlabs', 'kokoro', 'windows'];

// Kokoro voices worth offering: the model card's English voices graded C- or
// better (the D-grade ones sound robotic, which defeats the point). Order matters: a ghost with no voice picked gets DEFAULT_KOKORO[i],
// alternating gender/accent so a fresh cast never sounds like one person.
export const KOKORO_VOICES = [
  { id: 'af_heart', name: 'Heart', gender: 'female', accent: 'US' },
  { id: 'af_bella', name: 'Bella', gender: 'female', accent: 'US' },
  { id: 'af_nicole', name: 'Nicole (soft)', gender: 'female', accent: 'US' },
  { id: 'af_aoede', name: 'Aoede', gender: 'female', accent: 'US' },
  { id: 'af_kore', name: 'Kore', gender: 'female', accent: 'US' },
  { id: 'af_sarah', name: 'Sarah', gender: 'female', accent: 'US' },
  { id: 'af_nova', name: 'Nova', gender: 'female', accent: 'US' },
  { id: 'af_sky', name: 'Sky', gender: 'female', accent: 'US' },
  { id: 'am_michael', name: 'Michael', gender: 'male', accent: 'US' },
  { id: 'am_fenrir', name: 'Fenrir', gender: 'male', accent: 'US' },
  { id: 'am_puck', name: 'Puck', gender: 'male', accent: 'US' },
  { id: 'bf_emma', name: 'Emma', gender: 'female', accent: 'UK' },
  { id: 'bf_isabella', name: 'Isabella', gender: 'female', accent: 'UK' },
  { id: 'bm_george', name: 'George', gender: 'male', accent: 'UK' },
  { id: 'bm_fable', name: 'Fable', gender: 'male', accent: 'UK' },
];
export const DEFAULT_KOKORO = ['af_heart', 'am_michael', 'bf_emma', 'am_fenrir', 'af_bella', 'bm_george'];

export const ELEVEN_MODELS = [
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5 — fastest, half the credits' },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2 — most natural, slower' },
  { id: 'eleven_v3', label: 'v3 — most expressive (alpha)' },
];

const ELEVEN_API = 'https://api.elevenlabs.io/v1';
const KOKORO_MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';

/** The engine that will actually speak, given the saved settings. */
export function resolveEngine(config) {
  const want = config.app?.ttsEngine || 'auto';
  if (want === 'auto') return config.elevenlabs?.apiKey ? 'elevenlabs' : 'kokoro';
  return ENGINES.includes(want) ? want : 'kokoro';
}

/**
 * The voice a ghost speaks with on an engine: its own pick, else a distinct
 * default by roster position. `available` is the engine's voice-id list (only
 * needed for ElevenLabs, whose library differs per account).
 */
export function voiceForGhost(engine, ghost, index, available = []) {
  const own = ghost?.voice?.[engine];
  if (own) return own;
  if (engine === 'kokoro') return DEFAULT_KOKORO[index % DEFAULT_KOKORO.length];
  if (engine === 'elevenlabs') return available.length ? available[index % available.length] : '';
  return '';
}

/**
 * Text as a voice should read it: no emoji or control characters (a TTS
 * engine either skips them or reads "face with tears of joy" aloud), and
 * capped so one chat line can't run up a bill or a long synth.
 */
export function speakableText(text) {
  return String(text || '')
    .replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}‍️]/gu, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

export class Voices {
  /**
   * @param {object} config  live config object (read at call time, so hot edits apply)
   * @param {object} opts
   * @param {string} opts.modelDir  where the Kokoro model is cached (writable)
   * @param {import('./tts.js').SapiTts} opts.sapi  the Windows fallback
   */
  constructor(config, { modelDir, sapi }) {
    this.config = config;
    this.modelDir = modelDir;
    this.sapi = sapi;
    this.kokoro = null; // Promise<KokoroTTS>
    this.kokoroStatus = { state: 'idle', progress: 0 }; // idle | loading | ready | error
    this.elevenVoicesCache = null; // { key, voices }
  }

  engine() {
    return resolveEngine(this.config);
  }

  // ---------- Kokoro ----------
  loadKokoro() {
    if (this.kokoro) return this.kokoro;
    this.kokoroStatus = { state: 'loading', progress: 0 };
    this.kokoro = (async () => {
      const { env } = await import('@huggingface/transformers');
      env.cacheDir = this.modelDir; // never inside the (read-only, packaged) app folder
      // kokoro-js pulls in an Emscripten build of espeak (phonemizer) that, on
      // import, installs process-wide uncaughtException/unhandledRejection
      // handlers which rethrow — turning any stray rejection anywhere in the
      // app into a crash. Remove exactly the handlers that import added.
      const events = ['uncaughtException', 'unhandledRejection'];
      const before = new Map(events.map((e) => [e, process.listeners(e)]));
      const { KokoroTTS } = await import('kokoro-js');
      for (const e of events) {
        for (const l of process.listeners(e)) if (!before.get(e).includes(l)) process.removeListener(e, l);
      }
      const files = new Map();
      const tts = await KokoroTTS.from_pretrained(KOKORO_MODEL, {
        dtype: 'q8', // ~90 MB, near-fp32 quality on CPU
        device: 'cpu',
        progress_callback: (p) => {
          if (p.status !== 'progress' || !p.total) return;
          files.set(p.file, [p.loaded, p.total]);
          const [done, all] = [...files.values()].reduce((a, [l, t]) => [a[0] + l, a[1] + t], [0, 0]);
          this.kokoroStatus = { state: 'loading', progress: Math.round((100 * done) / all) };
        },
      });
      this.kokoroStatus = { state: 'ready', progress: 100 };
      console.log('[voices] Kokoro voice model ready.');
      return tts;
    })().catch((err) => {
      this.kokoro = null; // let the next line retry (e.g. after the network returns)
      this.kokoroStatus = { state: 'error', progress: 0, error: err.message };
      throw err;
    });
    return this.kokoro;
  }

  async synthKokoro(text, voice, rate) {
    const tts = await this.loadKokoro();
    const id = KOKORO_VOICES.some((v) => v.id === voice) ? voice : DEFAULT_KOKORO[0];
    const audio = await tts.generate(text, { voice: id, speed: clamp(rate, 0.5, 2) });
    return { audio: Buffer.from(audio.toWav()), type: 'audio/wav' };
  }

  // ---------- ElevenLabs ----------
  async elevenVoices(apiKey = this.config.elevenlabs?.apiKey) {
    if (!apiKey) return [];
    if (this.elevenVoicesCache?.key === apiKey) return this.elevenVoicesCache.voices;
    const res = await fetch(`${ELEVEN_API}/voices`, {
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(res.status === 401 ? 'ElevenLabs rejected the API key.' : `ElevenLabs voices: HTTP ${res.status}`);
    const body = await res.json();
    const voices = (body.voices || []).map((v) => ({
      id: v.voice_id,
      name: v.name,
      gender: v.labels?.gender || '',
      accent: v.labels?.accent || '',
      description: v.labels?.description || v.labels?.descriptive || '',
    }));
    this.elevenVoicesCache = { key: apiKey, voices };
    return voices;
  }

  async synthEleven(text, voice, rate, apiKey = this.config.elevenlabs?.apiKey) {
    if (!apiKey) throw new Error('No ElevenLabs API key saved.');
    const model = this.config.elevenlabs?.model || ELEVEN_MODELS[0].id;
    const speed = clamp(rate, 0.7, 1.2); // ElevenLabs' supported range
    const res = await fetch(`${ELEVEN_API}/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: model, ...(speed !== 1 ? { voice_settings: { speed } } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`ElevenLabs: HTTP ${res.status} ${detail.slice(0, 160)}`);
    }
    return { audio: Buffer.from(await res.arrayBuffer()), type: 'audio/mpeg' };
  }

  // ---------- one entry point ----------
  /** The voice catalog for an engine, for the settings pickers. */
  async listVoices(engine, { apiKey } = {}) {
    if (engine === 'kokoro') return KOKORO_VOICES;
    if (engine === 'elevenlabs') return this.elevenVoices(apiKey || undefined);
    if (engine === 'windows') return (await this.sapi.listVoices()).map((n) => ({ id: n, name: n }));
    return [];
  }

  /**
   * Speak `text` as a ghost. Returns { audio: Buffer, type, engine } or null.
   * Falls back to the Windows voice when the chosen engine fails, so a
   * network blip or a missing model never silences the cast mid-stream.
   *
   * @param {object} o
   * @param {object} [o.ghost]    the cast entry (for its per-engine voice)
   * @param {number} [o.index]    roster position (for a distinct default)
   * @param {string} [o.engine]   override (settings previews of unsaved picks)
   * @param {string} [o.voice]    override voice id
   * @param {string} [o.apiKey]   override key (an unsaved ElevenLabs key)
   */
  async synthesize(text, { ghost, index = 0, engine, voice, rate, apiKey } = {}) {
    const clean = speakableText(text);
    if (!clean) return null;
    const eng = engine && engine !== 'auto' ? engine : this.engine();
    const speed = Number(rate ?? this.config.app?.ttsRate) || 1;
    try {
      if (eng === 'kokoro') {
        return { ...(await this.synthKokoro(clean, voice || voiceForGhost('kokoro', ghost, index), speed)), engine: eng };
      }
      if (eng === 'elevenlabs') {
        let id = voice || voiceForGhost('elevenlabs', ghost, index);
        if (!id) id = voiceForGhost('elevenlabs', ghost, index, (await this.elevenVoices(apiKey || undefined)).map((v) => v.id));
        if (!id) throw new Error('No ElevenLabs voices on this account.');
        return { ...(await this.synthEleven(clean, id, speed, apiKey || undefined)), engine: eng };
      }
    } catch (err) {
      console.warn(`[voices] ${eng} failed (${err.message}) — using the Windows voice for this line.`);
    }
    const winVoice = eng === 'windows' ? voice || ghost?.voice?.windows || this.config.app?.ttsVoice : '';
    const wav = await this.sapi.synthesize(clean, { voice: winVoice, rate: speed });
    return wav ? { audio: wav, type: 'audio/wav', engine: 'windows' } : null;
  }

  /** Warm the local model at startup so the first spoken line isn't a download. */
  preload() {
    if (this.config.app?.tts === true && this.engine() === 'kokoro') {
      this.loadKokoro().catch((err) => console.warn('[voices] Kokoro model failed to load:', err.message));
    }
  }
}

export function modelDirFor(configPath) {
  return path.join(path.dirname(configPath), 'models');
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, Number(n) || 1));
}
