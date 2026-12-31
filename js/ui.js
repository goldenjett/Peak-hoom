import { BleManager } from './ble.js';
import { OP, cmdMeasure, cmdStopMeasure, decodeMeasurement } from './protocol.js';
import { downloadHistory, recordsToCsv } from './history.js';
import * as store from './store.js';

const ble = new BleManager(), $ = (id) => document.getElementById(id), view = $('view');
const TYPES = { totals: 'Daily totals', hr: 'Heart rate', hrv: 'HRV', spo2: 'SpO2', temp: 'Temperature', sleep: 'Sleep', steps: 'Steps' };
const ZONES = [['Easy', '#7b8aa8'], ['Fat burn', '#2a9d8f'], ['Aerobic', '#5aa02c'], ['Threshold', '#e8890c'], ['Maximum', '#d62839']];
let data = {}, live = {}, tab = 'Today', measuring = false, session = null, lastRx = 0, syncing = false;
let metric = 'hr', span = 7, night = 0, dtype = 'hr';
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const say = (t) => { $('msg').textContent = t; };
const day = (t) => new Date(t).toLocaleDateString('en-CA');
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const hm = (m) => `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`;
const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const maxHr = () => 220 - load('age', 25);
const zone = (hr) => Math.max(0, Math.min(4, Math.floor((hr / maxHr() - 0.5) * 10)));

async function refresh() {
  for (const k of Object.keys(TYPES)) data[k] = (await store.getRecords(k)).sort((a, b) => a.time - b.time);
  render();
}
// The band splits a night into blocks of one stage per minute; join blocks less than an hour apart.
function nights() {
  const out = [];
  for (const r of data.sleep || []) {
    const start = +new Date(r.time), last = out[out.length - 1];
    if (last && start - last.end < 3600000) { last.stages.push(...r.stages); last.end = start + r.stages.length * 60000; }
    else out.push({ start, end: start + r.stages.length * 60000, stages: [...r.stages] });
  }
  return out.reverse();
}
const asleep = (n) => n.stages.filter((s) => ['deep', 'light', 'REM'].includes(s.stage)).length;
// One number per calendar day.
function daily(k) {
  const m = new Map(), add = (d, v) => { if (v > 0) (m.get(d) || m.set(d, []).get(d)).push(v); };
  if (k === 'sleep') nights().forEach((n) => add(day(n.end), asleep(n) / 60));
  else if (k === 'steps') (data.totals || []).forEach((r) => add(day(r.time), r.steps));
  else (data[k] || []).forEach((r) => add(day(r.time), r.value));
  return [...m].map(([d, v]) => [d, k === 'sleep' ? v.reduce((a, b) => a + b) : k === 'steps' ? Math.max(...v) : avg(v)]).sort();
}
const card = (label, value, note = '') => `<div class="c"><small>${label}</small><div class="n">${value}</div><small>${note}</small></div>`;
function reading(k, liveValue, unit) {
  if (measuring && liveValue) return [`${liveValue} ${unit}`, 'Live now'];
  const r = (data[k] || []).filter((x) => x.value > 0).pop();
  return r ? [`${r.value} ${unit}`, `${day(r.time)} ${clock(r.time)}`] : ['-', 'No reading yet'];
}

const screens = {
  Today() {
    const n = nights()[0], st = daily('steps').pop(), h = (data.hrv || []).filter((r) => r.systolic > 0).pop();
    return `<button class="p w" data-a="measure">${measuring ? 'Stop measuring' : 'Measure now'}</button><div class="g" style="margin-top:10px">
      ${card('Heart rate', ...reading('hr', live.hr, 'bpm'))}${card('Blood oxygen', ...reading('spo2', live.spo2, '%'))}
      ${card('HRV', ...reading('hrv', live.hrv, 'ms'))}${card('Temperature', ...reading('temp', live.tempC, '°C'))}
      ${card('Last sleep', n ? hm(asleep(n)) : '-', n ? day(n.end) : '')}${card('Steps', st ? st[1] : '-', st ? st[0] : '')}</div>
      ${card('Blood pressure, rough estimate', measuring && live.systolic ? `${live.systolic}/${live.diastolic}` : h ? `${h.systolic}/${h.diastolic}` : '-', 'Not reliable for health decisions. Check with an arm cuff.')}`;
  },
  Sport() {
    const past = load('workouts', []).slice().reverse();
    if (session) {
      const z = live.hr ? zone(live.hr) : 0, s = Math.floor((Date.now() - session.start) / 1000);
      return `<div class="c" style="border-top:10px solid ${ZONES[z][1]}"><h2>${session.sport}</h2><div class="n big">${live.hr || '-'}</div>
        <small>bpm, zone ${z + 1} ${ZONES[z][0]}</small><div class="n">${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}</div></div>
        <button class="p w" data-a="finish">Finish and save</button><small>Keep this screen open during the session.</small>`;
    }
    return `<div class="g">${['Run', 'Gym', 'Cycle', 'Football', 'Swim', 'Other'].map((x) => `<button class="p" data-a="start" data-v="${x}">Start ${x}</button>`).join('')}</div>
      <p>Your age, for heart rate zones: <input data-c="age" type="number" min="10" max="90" value="${load('age', 25)}" style="width:80px"></p>
      ${past.map((w) => `<div class="c"><h2>${w.sport}, ${w.minutes} min</h2><small>${day(w.start)} ${clock(w.start)}. Average ${w.avg || '-'} bpm, peak ${w.max || '-'} bpm</small>
      <div style="display:flex;height:12px;margin-top:8px">${w.zones.map((v, i) => `<i style="flex:${v};background:${ZONES[i][1]}" title="${ZONES[i][0]}"></i>`).join('')}</div></div>`).join('')}`;
  },
  Trends() {
    const all = daily(metric), from = day(Date.now() - (span - 1) * 864e5), a = all.filter(([d]) => d >= from);
    const top = Math.max(...a.map((x) => x[1]), 1), w = 320 / span;
    const pick = { hr: 'Heart rate (daily average)', hrv: 'HRV', spo2: 'Blood oxygen', temp: 'Temperature', sleep: 'Sleep (hours)', steps: 'Steps' };
    const fmt = (v) => Math.round(v * 10) / 10;
    return `<select data-c="metric">${Object.entries(pick).map(([k, l]) => `<option value="${k}" ${k === metric ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select data-c="span">${[7, 30].map((d) => `<option value="${d}" ${d === span ? 'selected' : ''}>${d} days</option>`).join('')}</select>
      ${a.length ? `<div class="c"><svg viewBox="0 0 320 150">${a.map(([d, v]) => { const i = span - 1 - Math.round((Date.parse(day(Date.now())) - Date.parse(d)) / 864e5); return `<rect x="${i * w + 1}" y="${150 - v / top * 145}" width="${w - 2}" height="${v / top * 145}" rx="3" fill="var(--go)"><title>${d}: ${fmt(v)}</title></rect>`; }).join('')}</svg></div>
      <div class="g">${card('Latest day', fmt(a[a.length - 1][1]), a[a.length - 1][0])}${card(`Average, ${a.length} days with data`, fmt(avg(a.map((x) => x[1]))))}</div>
      <table>${a.slice().reverse().map(([d, v]) => `<tr><td>${d}</td><td>${fmt(v)}</td></tr>`).join('')}</table>` : '<p>No data for these days. Connect the band to sync.</p>'}`;
  },
  Sleep() {
    const list = nights(), n = list[night];
    if (!n) return '<p>No sleep yet. Wear the band overnight, then connect.</p>';
    const look = { awake: [0, '#e8890c'], REM: [1, '#2a9d8f'], light: [2, '#6b93ff'], deep: [3, '#3a3fbf'], unknown: [0, '#999'] };
    return `<select data-c="night">${list.map((x, i) => `<option value="${i}" ${i === night ? 'selected' : ''}>Woke ${day(x.end)} ${clock(x.end)}</option>`).join('')}</select>
      <div class="c"><div class="n">${hm(asleep(n))} asleep</div><small>${clock(n.start)} to ${clock(n.end)}</small>
      <svg viewBox="0 0 ${n.stages.length} 80" preserveAspectRatio="none" height="120">${n.stages.map((s, i) => `<rect x="${i}" y="${look[s.stage][0] * 20}" width="1.2" height="18" fill="${look[s.stage][1]}"/>`).join('')}</svg></div>
      <table>${['awake', 'REM', 'light', 'deep'].map((k) => `<tr><td><span style="color:${look[k][1]}">■</span> ${k}</td><td>${hm(n.stages.filter((s) => s.stage === k).length)}</td></tr>`).join('')}</table>`;
  },
  Data() {
    const r = data[dtype] || [];
    const show = (x) => dtype === 'totals' ? `${x.steps} steps, ${x.km} km, ${x.kcal} kcal` : dtype === 'sleep' ? `${x.stages.length} min block` : dtype === 'steps' ? `${x.steps} steps` : x.value;
    return `<select data-c="dtype">${Object.entries(TYPES).map(([k, l]) => `<option value="${k}" ${k === dtype ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <button data-a="csv">Export CSV</button> <button data-a="backup">Back up everything</button><p><small>${r.length} saved readings, newest first (up to 200 shown).</small></p>
      <table>${r.slice(-200).reverse().map((x) => `<tr><td>${day(x.time)} ${clock(x.time)}</td><td>${show(x)}</td></tr>`).join('')}</table>`;
  },
};
function render() {
  view.innerHTML = screens[tab]();
  $('nav').innerHTML = Object.keys(screens).map((t) => `<button data-a="tab" data-v="${t}" class="${t === tab ? 'on' : ''}">${t}</button>`).join('');
  $('conn').textContent = online ? 'Sync' : 'Connect band';
}
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text])); a.download = name; a.click();
}
async function sync() {
  if (syncing || measuring) return say('Stop measuring before syncing.');
  syncing = true;
  let failed = 0;
  for (const [k, label] of Object.entries(TYPES)) {
    say(`Syncing ${label.toLowerCase()}...`);
    try { await store.putRecords(k, await downloadHistory(ble, k)); } catch { failed++; }
  }
  syncing = false;
  say(failed ? `Sync finished, ${failed} types failed. Tap Sync to retry.` : `Synced at ${clock(Date.now())}.`);
  await refresh();
}
async function measure(on) {
  if (on && !online) throw new Error('Connect the band first.');
  if (on && syncing) throw new Error('Wait for the sync to finish.');
  measuring = on; live = {}; lastRx = Date.now();
  if (online) await ble.sendRaw(on ? cmdMeasure(1, 0, 0) : cmdStopMeasure());
}
let online = false, lock = null;
ble.on('disconnect', () => { online = false; measuring = false; say(session ? 'Band disconnected. Finish to save what was recorded.' : 'Band disconnected.'); $('conn').textContent = 'Connect band'; });
ble.on('notify', (e) => {
  const b = e.detail ?? e;
  if (!measuring || b[0] !== OP.MEASURE || b[1] === 0xff) return;
  const m = decodeMeasurement(b);
  for (const k of ['hr', 'spo2', 'hrv', 'systolic', 'diastolic', 'tempC']) if (m[k]) live[k] = m[k];
  lastRx = Date.now();
});
setInterval(() => {
  if (!measuring) return;
  if (Date.now() - lastRx > 10000) { live = {}; lastRx = Date.now(); ble.sendRaw(cmdMeasure(1, 0, 0)).catch(() => {}); }
  if (session && live.hr) { session.hr.push(live.hr); session.zones[zone(live.hr)]++; }
  if (tab === 'Today' || (tab === 'Sport' && session)) render();
}, 1000);
const actions = {
  tab: (v) => { tab = v; },
  measure: () => measure(!measuring),
  start: async (sport) => {
    await measure(true);
    session = { sport, start: Date.now(), hr: [], zones: [0, 0, 0, 0, 0] };
    lock = await navigator.wakeLock?.request('screen').catch(() => null);
  },
  finish: async () => {
    const { sport, start, hr, zones } = session;
    save('workouts', [...load('workouts', []), { sport, start, minutes: Math.round((Date.now() - start) / 60000), avg: hr.length ? Math.round(avg(hr)) : 0, max: hr.length ? Math.max(...hr) : 0, zones }]);
    session = null; lock?.release(); await measure(false);
  },
  csv: () => download(`${dtype}.csv`, recordsToCsv(dtype, data[dtype] || [])),
  backup: () => download('peak-athlete-backup.json', JSON.stringify({ data, workouts: load('workouts', []) })),
};
document.addEventListener('click', async (e) => {
  const el = e.target.closest('button'); if (!el) return;
  try {
    if (el.id === 'conn') {
      if (!online) { say('Choose your band in the list.'); await ble.connect(); online = true; }
      el.textContent = 'Sync'; await sync();
    } else if (el.dataset.a) { await actions[el.dataset.a](el.dataset.v); render(); if (online) $('conn').textContent = 'Sync'; }
  } catch (err) { say(err.message); }
});
document.addEventListener('change', (e) => {
  const k = e.target.dataset.c, v = e.target.value;
  if (k === 'age') save('age', Math.min(90, Math.max(10, +v || 25)));
  if (k === 'metric') metric = v; if (k === 'span') span = +v; if (k === 'night') night = +v; if (k === 'dtype') dtype = v;
  render();
});
refresh();
