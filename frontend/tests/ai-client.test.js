// Cliente de IA con fetch falso: FormData, token, errores HTTP y fallos simulados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiError, createAiClient, errorFromResponse, extensionFor } from '../js/ai-client.js';

const routes = { interpret: '/voice/interpret', health: '/voice/health' };
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

test('envía FormData con Bearer y SIN Content-Type manual', async () => {
  let req;
  const ai = createAiClient({ baseUrl: 'https://h', routes, timeoutMs: 1000, getToken: () => 'tok-123456789',
    fetchImpl: async (url, init) => { req = { url, init }; return json(200, { valido: true }); } });
  const r = await ai.interpretAudio({ blob: new Blob([new Uint8Array([1, 2])], { type: 'audio/webm' }), mime: 'audio/webm;codecs=opus', durationMs: 1234.4, provider: 'groq' });
  assert.equal(r.valido, true);
  assert.equal(req.url, 'https://h/voice/interpret');
  assert.equal(req.init.method, 'POST');
  assert.equal(req.init.headers.Authorization, 'Bearer tok-123456789');
  assert.equal(req.init.headers['Content-Type'], undefined);
  assert.equal(req.init.body.get('proveedor'), 'groq');
  assert.equal(req.init.body.get('duracion_ms'), '1234');
  assert.equal(req.init.body.get('audio').name, 'voz.webm');
});

test('sin sesión no llama al servicio', async () => {
  let llamado = false;
  const ai = createAiClient({ baseUrl: 'https://h', routes, timeoutMs: 1000, getToken: () => null, fetchImpl: async () => { llamado = true; } });
  await assert.rejects(ai.interpretText({ text: 'avanza', provider: 'groq' }), (e) => e.kind === 'auth');
  assert.equal(llamado, false);
});

test('errores HTTP se clasifican (429 cuota/límite, 504, 502 JSON, 413)', () => {
  assert.equal(errorFromResponse(429, { detail: { tipo: 'cuota', mensaje: 'x' } }, '30').kind, 'cuota');
  assert.equal(errorFromResponse(429, { detail: { tipo: 'cuota' } }, '30').retryAfter, 30);
  assert.equal(errorFromResponse(429, { detail: { tipo: 'limite' } }).kind, 'limite');
  assert.equal(errorFromResponse(504, { detail: { tipo: 'timeout' } }).kind, 'timeout');
  assert.equal(errorFromResponse(502, { detail: { tipo: 'json_invalido' } }).kind, 'json');
  assert.equal(errorFromResponse(413, { detail: { tipo: 'audio' } }).kind, 'audio');
  assert.equal(errorFromResponse(401, { detail: { tipo: 'auth' } }).kind, 'auth');
  assert.equal(errorFromResponse(503, { detail: { tipo: 'auth' } }).kind, 'sesion_api');
});

test('respuesta no JSON → error json; red caída → network; timeout → timeout', async () => {
  const mk = (fetchImpl, timeoutMs = 1000) => createAiClient({ baseUrl: 'https://h', routes, timeoutMs, getToken: () => 'tok-123456789', fetchImpl });
  await assert.rejects(mk(async () => new Response('<html>', { status: 200 })).interpretText({ text: 'a', provider: 'groq' }), (e) => e.kind === 'json');
  await assert.rejects(mk(async () => { throw new TypeError('Failed to fetch'); }).interpretText({ text: 'a', provider: 'groq' }), (e) => e.kind === 'network');
  const lento = (url, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new DOMException('abort', 'AbortError'))));
  await assert.rejects(mk(lento, 30).interpretText({ text: 'a', provider: 'groq' }), (e) => e.kind === 'timeout');
});

test('fallos simulados (Prueba D) no usan la red', async () => {
  let llamado = false;
  const ai = createAiClient({ baseUrl: 'https://h', routes, timeoutMs: 50, getToken: () => null, fetchImpl: async () => { llamado = true; } });
  for (const [fault, kind] of [['cuota', 'cuota'], ['timeout', 'timeout'], ['json', 'json']]) {
    await assert.rejects(ai.interpretText({ text: 'a', provider: 'groq', fault }), (e) => e instanceof AiError && e.kind === kind);
  }
  assert.equal(llamado, false);
});

test('extensión según MIME', () => {
  assert.equal(extensionFor('audio/webm;codecs=opus'), 'webm');
  assert.equal(extensionFor('audio/mp4'), 'mp4');
  assert.equal(extensionFor('video/x'), 'bin');
});
