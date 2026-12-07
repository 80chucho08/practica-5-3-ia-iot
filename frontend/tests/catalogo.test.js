// El catálogo del navegador y el del servicio auxiliar deben ser idénticos (un solo contrato).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SYMBOLS } from '../js/config.js';

test('frontend/js/config.js SYMBOLS == backend/schemas.py CATALOGO (símbolo, código y tipo)', () => {
  const py = readFileSync(new URL('../../backend/schemas.py', import.meta.url), 'utf8');
  const re = /"([A-Z_0-9]+)": \{"codigo": (\d+), "tipo": "(\w+)"/g;
  const backend = {};
  for (const m of py.matchAll(re)) backend[m[1]] = { codigo: Number(m[2]), tipo: m[3] };
  const front = Object.fromEntries(Object.entries(SYMBOLS).map(([s, d]) => [s, { codigo: d.codigo, tipo: d.tipo }]));
  assert.ok(Object.keys(backend).length >= 13);
  assert.deepEqual(front, backend);
});
