// The Fountain tab: a jet in the middle of the pool, its height, and "Show me the rainbow" (moves the sun so the
// 42 deg bow falls on the spray from this camera). The drops and mist are the mist module's (web/mist/); the column,
// the placement and the sun search are main.js's (passed in as `fountain`). The "Air and display" rows come from the
// module's CONTROL_SCHEMA.global; the schema's full labels and help go in each control's tooltip.
const SHORT = { breeze: 'Breeze', breezeFrom: 'From', humidity: 'Humidity', smear: 'Smear', grain: 'Sparkle grain', showDrops: 'Single drops', showMist: 'Fine mist' };
const UNIT = { um: 'µm', deg: '°', count: '', '%': '%' };
const unitOf = (u) => (u in UNIT ? UNIT[u] : u);
function fmt(v, row) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return String(v);
  const u = unitOf(row.unit), a = Math.abs(v);
  const s = row.kind === 'int' ? String(Math.round(v)) : a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(a >= 30 ? 0 : 1) : a >= 1 ? v.toFixed(1) : v.toFixed(2);
  return u === '°' || u === '%' ? s + u : u ? s + ' ' + u : s;
}
// log sliders run 0..1000 between min and max
const toPos = (row, v) => row.scale === 'log' ? 1000 * Math.log(v / row.min) / Math.log(row.max / row.min) : v;
function fromPos(row, p) {
  let v = row.scale === 'log' ? row.min * Math.pow(row.max / row.min, p / 1000) : +p;
  if (row.kind === 'int') return Math.round(v);
  const st = row.step || 0;
  if (row.scale === 'log') { const d = Math.pow(10, Math.floor(Math.log10(Math.max(v, 1e-9))) - 1); v = Math.round(v / d) * d; }
  else if (st) v = Math.round(v / st) * st;
  return +v.toPrecision(6);
}
const el = (tag, props = {}, kids = []) => { const e = document.createElement(tag); Object.assign(e, props); for (const k of kids) e.append(k); return e; };
function control(row, value, onChange) {
  const id = 'm_' + row.key + '_' + Math.random().toString(36).slice(2, 7);
  const title = row.label + (row.help ? ' — ' + row.help : '');
  const name = SHORT[row.key] || row.label;
  if (row.kind === 'bool') {
    const cb = el('input', { type: 'checkbox', id, checked: !!value, title });
    cb.onchange = () => onChange(cb.checked);
    return el('label', { className: 'mist-check', title }, [cb, ' ' + name]);
  }
  const label = el('label', { htmlFor: id, textContent: name, title });
  if (row.kind === 'enum') {
    const sel = el('select', { id, title });
    for (const o of row.options) sel.append(el('option', { value: o.value, textContent: o.label, selected: o.value === value }));
    sel.onchange = () => onChange(sel.value);
    return el('div', { className: 'row' }, [label, sel, el('span')]);
  }
  const out = el('output', { textContent: fmt(value, row) });
  const r = el('input', { type: 'range', id, title, min: row.scale === 'log' ? 0 : row.min, max: row.scale === 'log' ? 1000 : row.max,
    step: row.scale === 'log' ? 1 : (row.kind === 'int' ? 1 : row.step || 'any') });
  r.value = toPos(row, value);
  r.oninput = () => { const v = fromPos(row, +r.value); out.textContent = fmt(v, row); onChange(v); };
  return el('div', { className: 'row' }, [label, r, out]);
}

// fountain: { on(), setOn(bool), height(), setHeight(m), rainbow() -> message, status() -> message }
export function bindFountainUI({ mist, schema, $, fountain }) {
  const msg = $('#mistMsg'), bOn = $('#bFountain'), bBow = $('#bRainbow'), hIn = $('#fH'), hOut = $('#fHv');
  const say = (t) => { msg.textContent = t; };
  const sync = () => {
    const on = fountain.on();
    bOn.setAttribute('aria-pressed', on); bOn.textContent = on ? 'Fountain off' : 'Fountain on';
    hIn.value = fountain.height(); hOut.textContent = fountain.height().toFixed(1) + ' m';
  };
  bOn.onclick = () => { fountain.setOn(!fountain.on()); sync(); say(fountain.status()); };
  hIn.oninput = () => { hOut.textContent = (+hIn.value).toFixed(1) + ' m'; };
  hIn.onchange = () => { fountain.setHeight(+hIn.value); sync(); };
  bBow.onclick = () => { if (!fountain.on()) fountain.setOn(true); sync(); say(fountain.rainbow()); };
  const glob = $('#mistGlobal'); glob.replaceChildren();
  for (const row of schema.global) glob.append(control(row, mist.global[row.key], (v) => mist.setGlobal({ [row.key]: v })));
  sync();
  say('A jet of water in the middle of the pool. The rainbow shows only where the spray sits 42° from the point opposite the sun, so press "Show me the rainbow" to move the sun for where you are standing.');
  return { refresh: sync, placing: false };
}
