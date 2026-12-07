// Máquina de estados de voz y validación de propuestas con reloj falso (sin DOM ni red).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTROL_CONFIG, SYMBOLS } from '../js/config.js';
import { createVoiceController, STATES, validateProposal } from '../js/command-controller.js';

const V = { symbols: SYMBOLS, durationMinMs: 500, durationMaxMs: 1000 };
const ok = (o = {}) => ({ valido: true, transcripcion: 'avanza', codigo: 'AVANZAR', duracion_ms: 500, ...o });
const flush = () => new Promise((r) => setImmediate(r));

function setup({ failSend = false } = {}) {
  let t = 0; const timers = new Map(); let seq = 0;
  const calls = [];
  const sender = {
    kind: 'rest',
    async send(symbol) { calls.push(['send', symbol]); if (failSend) throw new Error('HTTP 503'); return { status: 202, estado: 'enviado', id_solicitud: 'x' }; },
    async stop() { calls.push(['stop']); return { status: 200, estado: 'detenido', id_solicitud: 'y' }; }
  };
  const c = createVoiceController({
    config: CONTROL_CONFIG, symbols: SYMBOLS, now: () => t,
    schedule: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: t + ms }); return id; },
    cancel: (id) => timers.delete(id)
  });
  const events = []; c.on((e) => events.push(e));
  c.setSender(sender);
  const advance = async (ms) => {
    t += ms;
    for (const [id, tm] of [...timers]) if (tm.at <= t) { timers.delete(id); await tm.fn(); }
    await flush();
  };
  return { c, calls, events, advance, timers };
}

async function proponer(c, raw = ok()) {
  assert.ok(c.beginRecording());
  const turn = c.beginInterpreting();
  await c.receiveInterpretation(turn, raw);
  return c.getState().proposal;
}

test('validateProposal: propuesta válida y normalización de toggles', () => {
  assert.deepEqual(validateProposal(ok(), V), { ok: true, proposal: { symbol: 'AVANZAR', codigo: 12, tipo: 'movimiento', duracionMs: 500, transcripcion: 'avanza' } });
  assert.equal(validateProposal(ok({ codigo: 'LUZ', duracion_ms: 700 }), V).proposal.duracionMs, 0);
});

test('validateProposal: JSON sintético inválido nunca genera comando', () => {
  const casos = [
    null, [], 'AVANZAR', {},
    ok({ codigo: 'VOLAR' }), ok({ codigo: 12 }), ok({ codigo: '__proto__' }), ok({ codigo: 'toString' }),
    ok({ duracion_ms: -1 }), ok({ duracion_ms: 1500 }), ok({ duracion_ms: 499 }), ok({ duracion_ms: 600.5 }), ok({ duracion_ms: '500' }),
    ok({ valido: 'true' }), ok({ valido: 1 }), ok({ transcripcion: 5 }),
    ok({ valido: false, codigo: null, motivo: 'orden negada' }), ok({ codigo_real: 3 })
  ];
  for (const raw of casos) assert.equal(validateProposal(raw, V).ok, false, JSON.stringify(raw));
});

test('validateProposal: código que no está en el catálogo real de la unidad se rechaza', () => {
  const r = validateProposal(ok(), { ...V, supports: (s) => s !== 'AVANZAR' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /catálogo real/);
});

test('inicia DESARMADO; sin habilitar no graba ni confirma', () => {
  const { c } = setup();
  assert.equal(c.getState().state, STATES.DESARMADO);
  assert.equal(c.beginRecording(), false);
  assert.equal(c.beginInterpreting(), null);
});

test('flujo completo: propuesta → confirmación → pulso → DETENER automático → LISTO', async () => {
  const { c, calls, advance } = setup();
  c.enable();
  const p = await proponer(c);
  assert.equal(c.getState().state, STATES.PROPUESTA);
  assert.deepEqual(calls, [], 'nada se envía sin confirmación');
  await c.confirm(p.id);
  assert.deepEqual(calls, [['send', 'AVANZAR']]);
  assert.equal(c.getState().state, STATES.CONFIRMADO);
  assert.equal(c.beginRecording(), false, 'un movimiento activo bloquea otra grabación');
  await advance(499);
  assert.deepEqual(calls, [['send', 'AVANZAR']]);
  await advance(1);
  assert.deepEqual(calls, [['send', 'AVANZAR'], ['stop']]);
  assert.equal(c.getState().state, STATES.LISTO);
});

test('cada propuesta exige su propia confirmación; doble confirmación envía una sola orden', async () => {
  const { c, calls } = setup();
  c.enable();
  const p = await proponer(c, ok({ codigo: 'LUZ', duracion_ms: 0, transcripcion: 'luces' }));
  await c.confirm(p.id);
  await c.confirm(p.id);
  assert.deepEqual(calls, [['send', 'LUZ']]);
  assert.equal(c.getState().state, STATES.LISTO);
});

test('la propuesta caduca y una grabación nueva la invalida', async () => {
  const { c, calls, advance } = setup();
  c.enable();
  let p = await proponer(c);
  await advance(CONTROL_CONFIG.proposalTtlMs);
  c.tick();
  assert.equal(c.getState().state, STATES.LISTO);
  assert.equal(await c.confirm(p.id), false);
  p = await proponer(c);
  assert.ok(c.beginRecording());
  assert.equal(c.getState().proposal, null);
  assert.equal(await c.confirm(p.id), false);
  assert.deepEqual(calls, []);
});

test('rechazo de la IA vuelve a LISTO sin comandos', async () => {
  const { c, calls, events } = setup();
  c.enable();
  await proponer(c, ok({ valido: false, codigo: null, duracion_ms: 0, motivo: 'varias órdenes' }));
  assert.equal(c.getState().state, STATES.LISTO);
  assert.ok(events.some((e) => e.type === 'rejected' && /varias/.test(e.reason)));
  assert.deepEqual(calls, []);
});

test('“alto” por voz detiene de inmediato sin confirmación y desarma', async () => {
  const { c, calls } = setup();
  c.enable();
  await proponer(c, ok({ codigo: 'DETENER', duracion_ms: 0, transcripcion: 'alto' }));
  assert.deepEqual(calls, [['stop']]);
  assert.equal(c.getState().state, STATES.DESARMADO);
});

test('DETENER durante el pulso: cancela el temporizador, ignora la respuesta tardía y no reanuda', async () => {
  const { c, calls, advance, events, timers } = setup();
  c.enable();
  const p = await proponer(c);
  const envio = c.confirm(p.id);
  await c.stop('botón');
  await envio;
  assert.equal(timers.size, 0);
  await advance(2000);
  assert.deepEqual(calls, [['send', 'AVANZAR'], ['stop']]);
  assert.equal(c.getState().state, STATES.DESARMADO);
  assert.ok(events.some((e) => e.type === 'late'));
});

test('DETENER funciona desarmado (directo, sin IA)', async () => {
  const { c, calls } = setup();
  await c.stop('botón');
  assert.deepEqual(calls, [['stop']]);
});

test('interpretación tardía tras DETENER se ignora', async () => {
  const { c, calls } = setup();
  c.enable();
  c.beginRecording();
  const turn = c.beginInterpreting();
  await c.stop('botón');
  c.enable();
  await c.receiveInterpretation(turn, ok());
  assert.equal(c.getState().state, STATES.LISTO);
  assert.equal(c.getState().proposal, null);
  assert.deepEqual(calls, [['stop']]);
});

test('error de IA (429/timeout/JSON) invalida, intenta DETENER y exige rearme', async () => {
  const { c, calls } = setup();
  c.enable();
  c.beginRecording();
  const turn = c.beginInterpreting();
  await c.aiFailed(turn, 'IA: cuota agotada');
  assert.equal(c.getState().state, STATES.ERROR);
  assert.deepEqual(calls, [['stop']]);
  assert.equal(c.enable(), false);
  assert.ok(c.reset());
  assert.equal(c.getState().state, STATES.DESARMADO);
  assert.equal(calls.length, 1, 'el rearme no reenvía nada');
});

test('fallo REST al confirmar → ERROR con intento de DETENER', async () => {
  const { c, calls } = setup({ failSend: true });
  c.enable();
  const p = await proponer(c);
  await c.confirm(p.id);
  assert.equal(c.getState().state, STATES.ERROR);
  assert.deepEqual(calls, [['send', 'AVANZAR'], ['stop']]);
});

test('desarmar (página oculta) con propuesta pendiente la invalida sin enviar', async () => {
  const { c, calls } = setup();
  c.enable();
  await proponer(c);
  await c.disarm('página oculta');
  assert.equal(c.getState().state, STATES.DESARMADO);
  assert.equal(c.getState().proposal, null);
  assert.deepEqual(calls, []);
});
