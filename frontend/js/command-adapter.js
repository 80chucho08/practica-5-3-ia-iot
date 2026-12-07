// Adaptador de comandos: traduce símbolos (propuestos por voz y confirmados) a llamadas REST reales. SIN DOM.
// Copia sin cambios de contrato del adaptador de la 5.2 (mismo mapa por CÓDIGO del catálogo real).
// Recibe las funciones de envío por inyección, así en CONTROL se le pasa su propio cliente REST
// (assets/js/core/api.js) y no se duplican contratos.

/**
 * Relaciona cada símbolo con el id_comando del catálogo real por su CÓDIGO. Pura.
 * @param {object} symbols SYMBOLS de config.js
 * @param {Array<{id_comando:number, codigo:number, nombre:string}>} catalog
 * @returns {{map: Record<string, {id_comando:number, nombre:string}>, missing: string[]}}
 */
export function mapSymbolsToCatalog(symbols, catalog) {
  const byCode = new Map();
  for (const c of catalog) if (!byCode.has(c.codigo)) byCode.set(c.codigo, c);
  const map = {};
  const missing = [];
  for (const [symbol, def] of Object.entries(symbols)) {
    if (def.tipo === 'stop') continue; // DETENER tiene ruta propia
    const c = byCode.get(def.codigo);
    if (c) map[symbol] = { id_comando: c.id_comando, nombre: c.nombre };
    else missing.push(symbol);
  }
  return { map, missing };
}

/**
 * @param {object} o
 * @param {(idComando:number) => Promise<object>} o.execute  POST …/ejecutar
 * @param {() => Promise<object>} o.stop                     POST …/detener
 * @param {Record<string, {id_comando:number}>} o.catalogMap  resultado de mapSymbolsToCatalog
 */
export function createRestSender({ execute, stop, catalogMap }) {
  return {
    kind: 'rest',
    /** ¿La unidad tiene este símbolo en su catálogo real? (el controlador no envía lo que no existe) */
    supports(symbol) { return Boolean(catalogMap[symbol]); },
    async send(symbol) {
      const entry = catalogMap[symbol];
      if (!entry) throw new Error(`${symbol} no está en el catálogo real de la unidad`);
      return execute(entry.id_comando);
    },
    async stop() { return stop(); }
  };
}
