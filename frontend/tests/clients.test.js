// Pruebas de los clientes WSS y del adaptador REST (copiados sin cambios de contrato de la 5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SYMBOLS, WS_EVENT_TYPES } from '../js/config.js';
import { backoffDelay, createWsClient, parseWsMessage, WS_STATUS } from '../js/ws-client.js';
import { createRestSender, mapSymbolsToCatalog } from '../js/command-adapter.js';

const flush = () => new Promise((r) => setImmediate(r));

test('parseWsMessage filtra JSON inválido, tipos desconocidos y otra unidad', () => {
  const ok = JSON.stringify({ tipo: 'comando_individual', id_vehiculo: 1, id_solicitud: 'abc', codigo: 4 });
  assert.equal(parseWsMessage(ok, 1, WS_EVENT_TYPES)?.codigo, 4);
  assert.equal(parseWsMessage('{no json', 1, WS_EVENT_TYPES), null);
  assert.equal(parseWsMessage('[1,2]', 1, WS_EVENT_TYPES), null);
  assert.equal(parseWsMessage(JSON.stringify({ tipo: 'inventado', id_vehiculo: 1 }), 1, WS_EVENT_TYPES), null);
  assert.equal(parseWsMessage(JSON.stringify({ tipo: 'comando_individual', id_vehiculo: 2 }), 1, WS_EVENT_TYPES), null);
  assert.equal(parseWsMessage(JSON.stringify({ tipo: 'error', mensaje: 'x' }), 1, WS_EVENT_TYPES)?.tipo, 'error');
});

test('backoff crece y respeta el tope', () => {
  const cfg = { baseMs: 1000, maxMs: 15000 };
  const mid = () => 0.5; // sin variación
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((a) => backoffDelay(a, cfg, mid)), [1000, 2000, 4000, 8000, 15000, 15000]);
  assert.ok(backoffDelay(10, cfg, () => 0.999) <= 15000); // la variación no pasa el tope
});

test('WSS: ticket rechazado con 4xx no reintenta', async () => {
  FakeWS.instances = [];
  let llamadas = 0;
  const err = Object.assign(new Error('HTTP 404: Vehículo no encontrado.'), { status: 404 });
  const client = createWsClient({
    url: 'wss://x/ws/vehiculos/1', vehicleId: 1, eventTypes: WS_EVENT_TYPES,
    reconnect: { baseMs: 1, maxMs: 2, maxAttempts: 5 },
    getTicket: async () => { llamadas += 1; throw err; }, WebSocketImpl: FakeWS
  });
  await client.connect();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(llamadas, 1);
  assert.equal(client.status, WS_STATUS.ERROR);
  assert.equal(FakeWS.instances.length, 0);
});

test('mapSymbolsToCatalog relaciona por código y reporta faltantes', () => {
  const catalog = [{ id_comando: 41, codigo: 4, nombre: 'izquierda_grua' }, { id_comando: 22, codigo: 2, nombre: 'derecha_grua' }];
  const { map, missing } = mapSymbolsToCatalog(SYMBOLS, catalog);
  assert.deepEqual(map.ORUGAS_IZQUIERDA, { id_comando: 41, nombre: 'izquierda_grua' });
  assert.equal(map.ORUGAS_DERECHA.id_comando, 22);
  assert.ok(missing.includes('SUBIR_PALA'));
  assert.ok(!('DETENER' in map) && !missing.includes('DETENER'));
});

test('createRestSender usa el id real y rechaza símbolos fuera del catálogo', async () => {
  const calls = [];
  const sender = createRestSender({ execute: async (id) => { calls.push(id); return { status: 200 }; }, stop: async () => { calls.push('stop'); }, catalogMap: { LUZ: { id_comando: 8 } } });
  await sender.send('LUZ');
  await sender.stop();
  await assert.rejects(sender.send('SUBIR_PALA'));
  assert.deepEqual(calls, [8, 'stop']);
});

// WebSocket falso controlable.
class FakeWS {
  static instances = [];
  constructor(url) { this.url = url; FakeWS.instances.push(this); this.sent = []; }
  send(d) { this.sent.push(d); }
  close(code = 1000, reason = '') { this.onclose?.({ code, reason }); }
  open() { this.onopen?.(); }
  drop(code = 1006) { this.onclose?.({ code, reason: '' }); }
  message(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
}

function makeClient(extra = {}) {
  FakeWS.instances = [];
  let n = 0;
  const statuses = []; const events = []; const closes = [];
  const client = createWsClient({
    url: 'wss://x/ws/vehiculos/1', vehicleId: 1, eventTypes: WS_EVENT_TYPES,
    reconnect: { baseMs: 1, maxMs: 2, maxAttempts: 2 },
    getTicket: async () => `ticket-${++n}`,
    onStatus: (s) => statuses.push(s.status), onEvent: (e) => events.push(e), onClose: (c) => closes.push(c),
    WebSocketImpl: FakeWS, ...extra
  });
  return { client, statuses, events, closes };
}

test('WSS: ticket nuevo por intento, eventos filtrados y nunca envía comandos', async () => {
  const { client, events } = makeClient();
  await client.connect();
  const ws1 = FakeWS.instances[0];
  assert.match(ws1.url, /\?ticket=ticket-1$/);
  ws1.open();
  assert.equal(client.status, WS_STATUS.CONECTADO);
  ws1.message({ tipo: 'comando_individual_completado', id_vehiculo: 1, id_solicitud: 'a' });
  ws1.message({ tipo: 'comando_individual_completado', id_vehiculo: 9, id_solicitud: 'b' });
  assert.equal(events.length, 1);
  ws1.drop();
  await new Promise((r) => setTimeout(r, 20)); await flush();
  const ws2 = FakeWS.instances[1];
  assert.match(ws2.url, /ticket-2$/);
  assert.deepEqual(ws1.sent, []);
  assert.deepEqual(ws2.sent, []); // no reproduce comandos al reconectar
});

test('WSS: límite de reintentos termina en ERROR; cierre intencional no reconecta', async () => {
  const { client, closes } = makeClient();
  await client.connect();
  FakeWS.instances[0].drop();
  for (let i = 0; i < 3; i += 1) {
    await new Promise((r) => setTimeout(r, 20)); await flush();
    FakeWS.instances.at(-1).drop();
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.status, WS_STATUS.ERROR);
  assert.equal(FakeWS.instances.length, 3); // 1 inicial + 2 reintentos
  assert.ok(closes.every((c) => c.intentional === false));

  const b = makeClient();
  await b.client.connect();
  FakeWS.instances[0].open();
  b.client.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(FakeWS.instances.length, 1);
});
