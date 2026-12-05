import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEngine, voiceForGhost, speakableText, Voices, KOKORO_VOICES, DEFAULT_KOKORO } from '../src/voices.js';
import { resolveCast, GHOST_NAMES } from '../src/cast.js';

test('auto picks ElevenLabs only when a key is saved', () => {
  assert.equal(resolveEngine({ app: { ttsEngine: 'auto' }, elevenlabs: { apiKey: 'k' } }), 'elevenlabs');
  assert.equal(resolveEngine({ app: { ttsEngine: 'auto' }, elevenlabs: { apiKey: '' } }), 'kokoro');
  assert.equal(resolveEngine({ app: {} }), 'kokoro');
  assert.equal(resolveEngine({ app: { ttsEngine: 'windows' } }), 'windows');
  assert.equal(resolveEngine({ app: { ttsEngine: 'bogus' } }), 'kokoro');
});

test('ghosts without a pick get distinct default voices', () => {
  const picks = [0, 1, 2, 3].map((i) => voiceForGhost('kokoro', {}, i));
  assert.equal(new Set(picks).size, 4);
  assert.equal(voiceForGhost('kokoro', { voice: { kokoro: 'bm_fable' } }, 0), 'bm_fable');
  assert.equal(voiceForGhost('elevenlabs', {}, 3, ['a', 'b']), 'b');
  assert.equal(voiceForGhost('elevenlabs', {}, 0, []), '');
  for (const id of DEFAULT_KOKORO) assert.ok(KOKORO_VOICES.some((v) => v.id === id), id);
});

test('speakable text drops emoji and control chars, and is capped', () => {
  assert.equal(speakableText('lol 😂🔥 nice\u0007 one 👍🏽'), 'lol nice one');
  assert.equal(speakableText('a'.repeat(1000)).length, 400);
  assert.equal(speakableText('🤖'), '');
});

test('a failing engine falls back to the Windows voice instead of going silent', async () => {
  const sapi = { synthesize: async () => Buffer.from('wav'), listVoices: async () => [] };
  const v = new Voices({ app: { ttsEngine: 'elevenlabs' }, elevenlabs: { apiKey: '' } }, { modelDir: '.', sapi });
  const out = await v.synthesize('hello');
  assert.equal(out.engine, 'windows');
  assert.equal(out.type, 'audio/wav');
  assert.equal(await v.synthesize('😂'), null); // nothing speakable, nothing synthesized
});

test('cast keeps per-ghost voices and the name pool is unique', () => {
  const [g] = resolveCast({ cast: [{ name: 'A', voice: { kokoro: 'af_bella' } }] });
  assert.deepEqual(g.voice, { kokoro: 'af_bella' });
  assert.equal(resolveCast({ cast: [{ name: 'A', voice: 'x' }] })[0].voice, undefined);
  assert.equal(new Set(GHOST_NAMES.map((n) => n.toLowerCase())).size, GHOST_NAMES.length);
});
