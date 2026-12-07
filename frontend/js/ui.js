// Capa de interfaz: SOLO DOM. Todo texto (incluidos mensajes remotos y transcripciones) va con textContent.
import { LOG_MAX_LINES } from './config.js';

const $ = (id) => document.getElementById(id);

function hora() {
  const d = new Date();
  return `${d.toLocaleTimeString('es-MX', { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export function createUi() {
  const consola = $('consola');
  const canvas = $('onda');
  const g = canvas.getContext('2d');

  function clearWave() {
    g.fillStyle = '#0a0f14'; g.fillRect(0, 0, canvas.width, canvas.height);
    g.strokeStyle = '#22303d'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, canvas.height / 2); g.lineTo(canvas.width, canvas.height / 2); g.stroke();
  }
  clearWave();

  return {
    log(msg, level = 'info') {
      const li = document.createElement('li');
      const t = document.createElement('time'); t.textContent = hora();
      const span = document.createElement('span'); span.textContent = String(msg); span.className = `l-${level}`;
      li.append(t, span);
      consola.append(li);
      while (consola.children.length > LOG_MAX_LINES) consola.firstElementChild.remove();
      consola.scrollTop = consola.scrollHeight;
    },
    clearLog() { consola.replaceChildren(); },
    setValue(id, text) { const el = $(id); if (el) el.textContent = String(text); },
    setControlState(state) { const b = $('estado-control'); b.dataset.state = state; b.textContent = state; },
    setIndicator(name, level, text) {
      const el = $(`ind-${name}`); if (!el) return;
      el.dataset.level = level;
      el.querySelector('b').textContent = text;
    },
    fillProviders(providers, selected) {
      $('sel-proveedor').replaceChildren(...providers.map((p) => { const o = new Option(p.etiqueta, p.id); o.selected = p.id === selected; return o; }));
    },
    fillPhraseTable(symbols) {
      $('tabla-frases').replaceChildren(...Object.entries(symbols).map(([sym, d]) => {
        const tr = document.createElement('tr');
        for (const txt of [d.etiqueta, String(d.codigo), d.frases.map((f) => `“${f}”`).join(', ')]) {
          const td = document.createElement('td'); td.textContent = txt; tr.append(td);
        }
        tr.title = sym;
        return tr;
      }));
    },
    /** Onda en vivo y progreso de la grabación. */
    drawWave(samples, level, elapsedMs, maxMs) {
      const w = canvas.width; const h = canvas.height;
      g.fillStyle = '#0a0f14'; g.fillRect(0, 0, w, h);
      g.lineWidth = 2; g.strokeStyle = level > 0.015 ? '#19c39c' : '#4a5866';
      g.beginPath();
      const step = samples.length / w;
      for (let x = 0; x < w; x++) {
        const y = h / 2 + samples[Math.floor(x * step)] * h * 1.6;
        if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
      this.setProgress(elapsedMs, maxMs);
    },
    setProgress(elapsedMs, maxMs) {
      const box = $('rec-progress');
      const pct = Math.min(100, (elapsedMs / maxMs) * 100);
      box.firstElementChild.style.width = `${pct}%`;
      box.setAttribute('aria-valuenow', (elapsedMs / 1000).toFixed(1));
      $('rec-tiempo').textContent = `${(elapsedMs / 1000).toFixed(1)} / ${maxMs / 1000} s`;
    },
    resetWave(maxMs) { clearWave(); this.setProgress(0, maxMs); },
    /** Botones de grabación según estado. */
    setRecordingUi({ recording, canRecord, reason }) {
      for (const id of ['btn-grabar', 'btn-grabar-bar']) {
        const b = $(id);
        b.classList.toggle('recording', recording);
        // aria-disabled (no `disabled`): conserva el foco y explica el motivo al pulsar.
        b.setAttribute('aria-disabled', String(!recording && !canRecord));
        b.setAttribute('aria-pressed', String(recording));
      }
      $('lbl-grabar').textContent = recording ? 'Finalizar' : 'Grabar';
      $('btn-grabar-bar').textContent = recording ? '■ Finalizar grabación' : '● Grabar';
      $('btn-finalizar').disabled = !recording;
      $('btn-cancelar').disabled = !recording;
      if (reason !== undefined) $('txt-mic').textContent = reason;
    },
    showProposal(p, etiqueta) {
      $('caja-propuesta').hidden = !p;
      if (!p) return;
      const dur = p.tipo === 'movimiento' ? ` · ${p.duracionMs} ms` : '';
      $('txt-propuesta').textContent = `${etiqueta} (código ${p.codigo})${dur}`;
    },
    setJson(obj) { $('v-json').textContent = obj ? JSON.stringify(obj, null, 2) : '{}'; },
    showError(info) {
      $('caja-error').hidden = !info;
      $('btn-rearmar').disabled = !info;
      if (!info) return;
      $('txt-error').textContent = info.texto;
      $('txt-error-accion').textContent = info.accion;
    },
    nudge(id) {
      const b = $(id);
      b.classList.remove('nudge'); void b.offsetWidth; b.classList.add('nudge');
      navigator.vibrate?.(60);
    }
  };
}
