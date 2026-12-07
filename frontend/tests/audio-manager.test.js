// Funciones puras de captura + manejo de permisos con navegador falso.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VOICE_CONFIG } from '../js/config.js';
import { classifyRecording, createAudioManager, pickMimeType, rms } from '../js/audio-manager.js';

test('pickMimeType elige el primero soportado', () => {
  assert.equal(pickMimeType(VOICE_CONFIG.mimeCandidates, (m) => m === 'audio/mp4'), 'audio/mp4');
  assert.equal(pickMimeType(VOICE_CONFIG.mimeCandidates, () => false), '');
  assert.equal(pickMimeType(VOICE_CONFIG.mimeCandidates, undefined), '');
});

test('rms', () => {
  assert.equal(rms(new Float32Array(10)), 0);
  assert.ok(Math.abs(rms(Float32Array.from([0.5, -0.5])) - 0.5) < 1e-9);
});

test('classifyRecording: silencio, audio incompleto, vacío y tamaño', () => {
  const base = { durationMs: 1500, bytes: 20000, peakRms: 0.2 };
  assert.equal(classifyRecording(base, VOICE_CONFIG).ok, true);
  assert.match(classifyRecording({ ...base, peakRms: 0.005 }, VOICE_CONFIG).reason, /silencio/);
  assert.match(classifyRecording({ ...base, durationMs: 200 }, VOICE_CONFIG).reason, /incompleto/);
  assert.match(classifyRecording({ ...base, bytes: 0 }, VOICE_CONFIG).reason, /vacía/);
  assert.match(classifyRecording({ ...base, bytes: 3e6 }, VOICE_CONFIG).reason, /mayor/);
});

test('soporte: sin HTTPS o sin MediaRecorder se reporta (para ofrecer texto de prueba)', () => {
  assert.match(createAudioManager({ config: VOICE_CONFIG, env: { isSecureContext: false } }).support().reason, /HTTPS/);
  const sinMR = { isSecureContext: true, navigator: { mediaDevices: { getUserMedia() {} } } };
  assert.match(createAudioManager({ config: VOICE_CONFIG, env: sinMR }).support().reason, /MediaRecorder/);
});

test('permiso denegado → AudioError denied', async () => {
  class MR { static isTypeSupported() { return true; } }
  const env = { isSecureContext: true, MediaRecorder: MR,
    navigator: { mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); } } } };
  await assert.rejects(createAudioManager({ config: VOICE_CONFIG, env }).start(), (e) => e.kind === 'denied');
});

test('graba, entrega Blob y libera las pistas; cancelar descarta', async () => {
  let pistasDetenidas = 0;
  class MR {
    static isTypeSupported(m) { return m.startsWith('audio/webm'); }
    constructor(stream, opts) { this.mimeType = opts.mimeType; this.state = 'inactive'; }
    start() { this.state = 'recording'; setTimeout(() => this.ondataavailable({ data: new Blob([new Uint8Array(100)]) }), 1); }
    stop() { this.state = 'inactive'; setTimeout(() => this.onstop(), 2); }
  }
  const stream = { getTracks: () => [{ stop: () => { pistasDetenidas++; } }] };
  const env = { isSecureContext: true, MediaRecorder: MR, navigator: { mediaDevices: { getUserMedia: async () => stream } } };
  const am = createAudioManager({ config: VOICE_CONFIG, env });
  const p = am.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(am.recording, true);
  am.finish();
  const r = await p;
  assert.equal(r.bytes, 100);
  assert.equal(r.mime, 'audio/webm;codecs=opus');
  assert.equal(pistasDetenidas, 1);
  assert.equal(am.recording, false);

  const p2 = am.start();
  await new Promise((r2) => setTimeout(r2, 10));
  am.cancel();
  await assert.rejects(p2, (e) => e.kind === 'cancelled');
  assert.equal(pistasDetenidas, 2);
});
