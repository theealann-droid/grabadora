// Grabadora: interfaz, biblioteca, grabación y edición. El trabajo pesado va en engine-worker.js.
import * as DB from './storage.js';
import { Recorder, listMics, unlockLabels } from './recorder.js';
import { WaveView } from './waveview.js';
import { Player } from './player.js';
import * as EDL from './edl.js';

const $ = (id) => document.getElementById(id);
window.__err = [];
window.addEventListener('error', e => window.__err.push(String(e.message)));
window.addEventListener('unhandledrejection', e => window.__err.push(String(e.reason && e.reason.message || e.reason)));

// ---------- utilidades ----------
function fmtTime(sec, dec = 2) {
  if (!isFinite(sec)) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec - Math.floor(sec / 60) * 60;
  const ss = s.toFixed(dec).padStart(dec ? 3 + dec : 2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
const fmtDur = (sec) => fmtTime(sec, 0);
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
function safeName(n) { return (n || 'grabacion').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 80) || 'grabacion'; }

function dialog({ title, text = '', input = null, buttons }) {
  return new Promise(resolve => {
    const d = $('dlg');
    $('dlgT').textContent = title; $('dlgP').textContent = text; $('dlgP').hidden = !text;
    const inp = $('dlgIn'); inp.hidden = input == null; if (input != null) inp.value = input;
    const box = $('dlgBtns'); box.textContent = '';
    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = 'btn ' + (b.cls || ''); el.textContent = b.label; el.type = 'button';
      el.onclick = () => { d.close(); resolve({ v: b.v, text: inp.value }); };
      box.append(el);
    }
    d.oncancel = () => resolve({ v: null });
    d.showModal();
    if (input != null) { inp.focus(); inp.select(); }
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); d.close(); resolve({ v: buttons[buttons.length - 1].v, text: inp.value }); } };
  });
}

// ---------- worker ----------
const worker = new Worker(new URL('./engine-worker.js', import.meta.url), { type: 'module' });
const waits = new Map();
let reqSeq = 1;
let progressCb = null;
function call(type, payload = {}, transfer = []) {
  const req = reqSeq++;
  return new Promise((resolve, reject) => {
    waits.set(req, { resolve, reject });
    worker.postMessage({ type, req, ...payload }, transfer);
  });
}
const engine = { worker };
const player = new Player(engine);
let expPlayer = null;
worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'block') { player.onBlock(m); if (expPlayer) expPlayer.onBlock(m); return; }
  if (m.type === 'progress') { if (progressCb) progressCb(m); return; }
  const w = waits.get(m.req);
  if (!w) return;
  waits.delete(m.req);
  if (m.type === 'error') w.reject(new Error(m.message)); else w.resolve(m);
};
worker.onerror = (e) => { window.__err.push('worker: ' + e.message); toast('Error en el motor de audio'); };

// ---------- ocupado / progreso ----------
let busyCancel = null;
function busy(text, cancel) {
  $('busy').hidden = false; $('busyT').textContent = text; setBar(0);
  busyCancel = cancel || null; $('busyCancel').hidden = !cancel;
}
function setBar(f) { $('busyBar').style.transform = `scaleX(${Math.max(0, Math.min(1, f))})`; }
function unbusy() { $('busy').hidden = true; progressCb = null; busyCancel = null; }
$('busyCancel').onclick = () => { if (busyCancel) busyCancel(); };

// ---------- vistas ----------
function show(view) {
  for (const v of ['vEmpty', 'vRec', 'vEdit']) $(v).hidden = v !== view;
  $('transport').hidden = view !== 'vEdit';
  document.body.classList.remove('lib-open');
  if (view === 'vEdit') requestAnimationFrame(() => wv.layout());
  if (view === 'vRec') requestAnimationFrame(() => sizeRecCanvases());
}
$('btnLib').onclick = () => document.body.classList.toggle('lib-open');
$('scrim').onclick = () => document.body.classList.remove('lib-open');

// ---------- biblioteca ----------
let cur = null; // grabación abierta
const recorder = new Recorder();

async function refreshLib() {
  const recs = await DB.listRecs();
  const ul = $('recList'); ul.textContent = '';
  $('libEmpty').hidden = recs.length > 0;
  $('libCount').textContent = recs.length ? String(recs.length) : '';
  for (const r of recs) {
    const li = document.createElement('li');
    li.className = 'rec-item' + (cur && cur.meta.id === r.id ? ' active' : '');
    const len = r.edl ? EDL.total(r.edl) : r.length;
    const d = new Date(r.created);
    const main = document.createElement('div'); main.className = 'ri-main';
    const nm = document.createElement('div'); nm.className = 'ri-name'; nm.textContent = r.name;
    const sub = document.createElement('div'); sub.className = 'ri-sub';
    sub.textContent = `${d.toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' })} ${d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })} · ${fmtDur(len / r.sampleRate)}` + (r.status === 'grabando' ? ' · grabando' : r.recovered ? ' · recuperada' : '');
    main.append(nm, sub);
    const more = document.createElement('button');
    more.className = 'btn ri-more'; more.setAttribute('aria-label', 'Opciones');
    more.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>';
    more.onclick = (e) => { e.stopPropagation(); itemMenu(r, more); };
    li.append(main, more);
    li.onclick = () => { if (r.status !== 'grabando') openRec(r.id); };
    ul.append(li);
  }
}

function itemMenu(r, anchor) {
  document.querySelectorAll('.menu').forEach(m => m.remove());
  const m = document.createElement('div'); m.className = 'menu';
  const add = (label, fn, cls) => { const b = document.createElement('button'); b.className = 'btn ' + (cls || ''); b.textContent = label; b.onclick = () => { m.remove(); fn(); }; m.append(b); };
  add('Renombrar', () => renameRec(r));
  add('Duplicar', async () => { const c = await DB.duplicateRec(r.id, r.name + ' (copia)'); await refreshLib(); toast('Duplicada: ' + c.name); });
  add('Borrar', () => deleteRec(r), 'danger');
  document.body.append(m);
  const b = anchor.getBoundingClientRect();
  m.style.left = Math.min(window.innerWidth - 200, b.left) + 'px';
  m.style.top = Math.min(window.innerHeight - 170, b.bottom + 4) + 'px';
  setTimeout(() => document.addEventListener('pointerdown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('pointerdown', off); } }), 0);
}

async function renameRec(r) {
  const res = await dialog({ title: 'Renombrar', input: r.name, buttons: [{ label: 'Cancelar', v: 0, cls: 'ghost' }, { label: 'Guardar', v: 1, cls: 'primary' }] });
  if (res.v !== 1 || !res.text.trim()) return;
  const meta = await DB.getRec(r.id); meta.name = res.text.trim(); await DB.putRec(meta);
  if (cur && cur.meta.id === r.id) { cur.meta.name = meta.name; $('edName').value = meta.name; }
  refreshLib();
}

async function deleteRec(r) {
  const res = await dialog({ title: '¿Borrar grabación?', text: `«${r.name}» se borrará de este dispositivo. No se puede deshacer.`, buttons: [{ label: 'Cancelar', v: 0, cls: 'ghost' }, { label: 'Borrar', v: 1, cls: 'danger' }] });
  if (res.v !== 1) return;
  if (cur && cur.meta.id === r.id) { player.pause(); cur = null; show('vEmpty'); }
  await DB.deleteRec(r.id);
  refreshLib(); toast('Grabación borrada');
}

// Tomas que quedaron a medias (pestaña cerrada durante la grabación)
async function recoverDangling() {
  for (const r of await DB.listRecs()) {
    if (r.status === 'grabando' && !(recorder.meta && recorder.meta.id === r.id)) {
      r.status = 'lista'; r.recovered = true;
      if (r.length === 0) await DB.deleteRec(r.id); else await DB.putRec(r);
    }
  }
}

// ---------- importar ----------
async function importFiles(files) {
  if (!files || !files.length) return;
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  let lastId = null;
  try {
    for (const f of files) {
      busy(`Importando «${f.name}»…`); setBar(0.1);
      let buf;
      try { buf = await ac.decodeAudioData(await f.arrayBuffer()); }
      catch (e) { unbusy(); toast(`No se pudo leer «${f.name}» (formato no compatible)`, 4000); continue; }
      setBar(0.5);
      const nch = Math.min(2, buf.numberOfChannels);
      const id = DB.newId();
      const meta = { id, name: f.name.replace(/\.[^.]+$/, ''), created: Date.now(), sampleRate: buf.sampleRate, channels: nch, length: buf.length, status: 'lista', edl: null, imported: true };
      await DB.putRec({ ...meta, status: 'grabando' });
      const CH = buf.sampleRate * 10;
      const chans = []; for (let c = 0; c < nch; c++) chans.push(buf.getChannelData(c));
      for (let i = 0, k = 0; i < buf.length; i += CH, k++) {
        await DB.putChunk(id, k, chans.map(d => d.slice(i, Math.min(buf.length, i + CH))));
        setBar(0.5 + 0.5 * i / buf.length);
      }
      await DB.putRec(meta);
      lastId = id;
    }
  } finally { unbusy(); try { ac.close(); } catch (e) { /* */ } }
  await refreshLib();
  if (lastId) openRec(lastId);
}
for (const id of ['fileImport', 'fileImport2']) $(id).addEventListener('change', (e) => { importFiles([...e.target.files]); e.target.value = ''; });

// ---------- grabadora ----------
const PREF = JSON.parse(localStorage.getItem('grabadora.pref') || '{}');
const savePref = () => localStorage.setItem('grabadora.pref', JSON.stringify(PREF));

async function fillMics() {
  const sel = $('micSel');
  let mics = await listMics();
  if (mics.length && !mics.some(m => m.label)) { try { await unlockLabels(); mics = await listMics(); } catch (e) { /* sin permiso */ } }
  sel.textContent = '';
  for (const m of mics) {
    const o = document.createElement('option'); o.value = m.deviceId; o.textContent = m.label || 'Micrófono'; sel.append(o);
  }
  if (PREF.mic && mics.some(m => m.deviceId === PREF.mic)) sel.value = PREF.mic;
}

function defaultName() {
  const d = new Date();
  return `Grabación ${d.toLocaleDateString('es', { day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}`;
}

async function enterRecorder() {
  if (cur) { player.pause(); }
  show('vRec');
  $('recName').value = defaultName();
  for (const [k, id] of [['ns', 'optNs'], ['ec', 'optEc'], ['agc', 'optAgc']]) $(id).checked = !!PREF[k];
  const secure = window.isSecureContext && navigator.mediaDevices && window.AudioWorkletNode;
  $('recInsecure').hidden = !!secure;
  for (const id of ['btnMon', 'btnRec']) $(id).disabled = !secure;
  if (!secure) return;
  try { await fillMics(); await openMic(); } catch (e) { toast('No se pudo abrir el micrófono: ' + e.message, 4500); }
}

async function openMic() {
  await recorder.close();
  const opt = { ns: $('optNs').checked, ec: $('optEc').checked, agc: $('optAgc').checked };
  await recorder.open($('micSel').value, opt);
  $('btnMon').textContent = 'Micrófono activo'; $('btnMon').disabled = true;
  updateRecUI();
}
$('btnMon').onclick = () => openMic().catch(e => toast('No se pudo abrir el micrófono: ' + e.message, 4500));
$('micSel').onchange = () => { PREF.mic = $('micSel').value; savePref(); if (recorder.state === 'monitor') openMic(); };
for (const [k, id] of [['ns', 'optNs'], ['ec', 'optEc'], ['agc', 'optAgc']]) {
  $(id).onchange = () => { PREF[k] = $(id).checked; savePref(); if (recorder.state === 'monitor') openMic(); };
}
recorder.onError = (e) => toast('Error guardando la toma: ' + e.message, 5000);

$('btnRec').onclick = async () => {
  try {
    if (recorder.state === 'idle') await openMic();
    if (recorder.state === 'monitor') { await recorder.record($('recName').value.trim() || defaultName()); refreshLib(); }
    else if (recorder.state === 'rec' || recorder.state === 'paused') return stopRec();
  } catch (e) { toast('No se pudo grabar: ' + e.message, 4500); }
  updateRecUI();
};
$('btnPause').onclick = () => { if (recorder.state === 'rec') recorder.pause(); else recorder.resume(); updateRecUI(); };
$('btnStop').onclick = () => stopRec();
$('clipLed').onclick = () => recorder.resetClip();

async function stopRec() {
  const meta = await recorder.stop();
  updateRecUI();
  if (!meta) return;
  await recorder.close();
  await refreshLib();
  if (meta.length > 0) openRec(meta.id);
  else { await DB.deleteRec(meta.id); refreshLib(); }
}

function updateRecUI() {
  const s = recorder.state;
  $('btnRec').classList.toggle('on', s === 'rec' || s === 'paused');
  $('btnRec').setAttribute('aria-label', s === 'rec' || s === 'paused' ? 'Detener' : 'Grabar');
  $('btnPause').disabled = !(s === 'rec' || s === 'paused');
  $('btnPause').textContent = s === 'paused' ? 'Reanudar' : 'Pausa';
  $('btnStop').disabled = !(s === 'rec' || s === 'paused');
  $('recState').textContent = { idle: 'Micrófono apagado', monitor: 'Listo · revisa el nivel', rec: 'Grabando', paused: 'En pausa', stopping: 'Guardando…' }[s] || '';
  $('recState').classList.toggle('on', s === 'rec');
  if (s === 'idle') { $('btnMon').textContent = 'Activar micrófono'; $('btnMon').disabled = false; }
  for (const id of ['micSel', 'optNs', 'optEc', 'optAgc']) $(id).disabled = s === 'rec' || s === 'paused';
}

// Medidor y onda en vivo: ~30 fps, sin crear objetos por frame.
const meterC = $('meter'), liveC = $('liveWave');
let mW = 1, mH = 1, lW = 1, lH = 1, rDpr = 1, lastRecDraw = 0, lastTimer = '';
function sizeRecCanvases() {
  rDpr = Math.min(2, window.devicePixelRatio || 1);
  const a = meterC.getBoundingClientRect(), b = liveC.getBoundingClientRect();
  mW = Math.max(1, a.width); mH = Math.max(1, a.height); lW = Math.max(1, b.width); lH = Math.max(1, b.height);
  meterC.width = mW * rDpr; meterC.height = mH * rDpr; liveC.width = lW * rDpr; liveC.height = lH * rDpr;
}
new ResizeObserver(() => { if (!$('vRec').hidden) sizeRecCanvases(); }).observe($('vRec'));
const mg = meterC.getContext('2d'), lg = liveC.getContext('2d');
const dbX = (db) => Math.max(0, Math.min(1, (db + 60) / 60));
function drawRec(t) {
  requestAnimationFrame(drawRec);
  if ($('vRec').hidden || t - lastRecDraw < 33) return;
  lastRecDraw = t;
  const R = recorder;
  // medidor
  mg.setTransform(rDpr, 0, 0, rDpr, 0, 0);
  mg.clearRect(0, 0, mW, mH);
  const live = R.state !== 'idle';
  const pk = live ? 20 * Math.log10(R.peak + 1e-9) : -90, rm = live ? 20 * Math.log10(R.rms + 1e-9) : -90, hd = live ? 20 * Math.log10(R.hold + 1e-9) : -90;
  const bh = mH - 16;
  mg.fillStyle = 'rgba(255,255,255,.05)'; mg.fillRect(0, 0, mW, bh);
  mg.fillStyle = '#3d7fe0'; mg.fillRect(0, 0, mW * dbX(pk), bh);
  mg.fillStyle = '#8fc0ff'; mg.fillRect(0, bh * 0.3, mW * dbX(rm), bh * 0.4);
  mg.fillStyle = 'rgba(255,190,90,.16)'; mg.fillRect(mW * dbX(-6), 0, mW * (1 - dbX(-6)), bh);
  mg.fillStyle = '#fff'; mg.fillRect(Math.min(mW - 2, mW * dbX(hd)), 0, 2, bh);
  mg.fillStyle = 'rgba(220,228,245,.55)'; mg.font = '10px system-ui, sans-serif'; mg.textBaseline = 'bottom';
  for (let d = -60; d <= 0; d += 6) { const x = mW * dbX(d); mg.fillRect(x, bh, 1, 3); if (d % 12 === 0) mg.fillText(String(d), Math.min(mW - 14, x + 2), mH); }
  $('clipLed').classList.toggle('on', R.clip);
  // onda en vivo
  lg.setTransform(rDpr, 0, 0, rDpr, 0, 0);
  lg.clearRect(0, 0, lW, lH);
  const mid = lH / 2, n = R.cols;
  lg.fillStyle = 'rgba(255,255,255,.07)'; lg.fillRect(0, mid, lW, 1);
  lg.fillStyle = R.state === 'rec' ? '#ff7b88' : '#8fb0e0';
  const cw = lW / n;
  for (let i = 0; i < n; i++) {
    const j = (R.wpos + i) % n;
    const y0 = mid - R.wmax[j] * (mid - 4), y1 = mid - R.wmin[j] * (mid - 4);
    lg.fillRect(i * cw, y0, Math.max(1, cw), Math.max(1, y1 - y0));
  }
  const tx = fmtTime(R.state === 'rec' || R.state === 'paused' ? R.seconds() : 0, 1).padStart(6, '0');
  if (tx !== lastTimer) { $('recTimer').textContent = tx; lastTimer = tx; }
}
requestAnimationFrame(drawRec);

$('btnNew').onclick = $('btnNew2').onclick = () => enterRecorder();

// ---------- editor ----------
const wv = new WaveView($('wave'), $('overview'));
let edlVer = 0, saveT = 0;

async function openRec(id) {
  if (recorder.state === 'rec' || recorder.state === 'paused') { toast('Detén la grabación antes de abrir otra'); return; }
  await recorder.close(); updateRecUI();
  player.pause();
  const meta = await DB.getRec(id);
  if (!meta) return;
  busy(`Abriendo «${meta.name}»…`);
  progressCb = (m) => setBar(m.frac);
  let res;
  try { res = await call('load', { id, nch: meta.channels || 1, sr: meta.sampleRate }); }
  catch (e) { unbusy(); toast('No se pudo abrir: ' + e.message, 4500); return; }
  unbusy();
  const segs = meta.edl && meta.edl.length ? meta.edl : [[0, res.length]];
  cur = { meta, sr: res.sr, nch: res.nch, len: res.length, floorDb: res.floorDb, segs: null, cum: null, total: 0, undo: [], redo: [], sel: null, head: 0, sil: null, enhVer: -1 };
  player.ensure(res.sr, res.nch);
  player.enh = false; $('enhOn').checked = false; $('expEnh').checked = false; $('enhInfo').textContent = '';
  wv.setData(res.peaks, res.sr);
  setSegs(segs, true);
  show('vEdit');
  $('edName').value = meta.name;
  wv.head = 0; wv.sel = null;
  requestAnimationFrame(() => { wv.layout(); wv.fit(); });
  updateEditUI();
  refreshLib();
  if (activeTab === 'tSil') detectSil();
}

function setSegs(segs, initial) {
  cur.segs = segs; cur.cum = EDL.cumulative(segs); cur.total = cur.cum[cur.cum.length - 1];
  edlVer++;
  worker.postMessage({ type: 'edl', segs, ver: edlVer });
  wv.setEdl(segs, cur.cum, cur.total);
  if (cur.head > cur.total) cur.head = cur.total;
  $('edInfo').textContent = `${fmtDur(cur.total / cur.sr)} · ${cur.sr / 1000} kHz · ${cur.nch === 1 ? 'mono' : 'estéreo'}`;
  if (!initial) {
    clearTimeout(saveT);
    saveT = setTimeout(() => { if (cur) { cur.meta.edl = cur.segs; DB.putRec(cur.meta).then(refreshLib); } }, 400);
    if (activeTab === 'tSil' && !silHidden) detectSil();
  }
}

function commit(segs) {
  if (!cur) return;
  if (player.playing) stopPlay();
  cur.undo.push(cur.segs); cur.redo.length = 0;
  setSegs(segs);
  updateEditUI();
}
function undo() { if (!cur || !cur.undo.length) return; if (player.playing) stopPlay(); cur.redo.push(cur.segs); setSegs(cur.undo.pop()); wv.setSel(null); cur.sel = null; updateEditUI(); }
function redo() { if (!cur || !cur.redo.length) return; if (player.playing) stopPlay(); cur.undo.push(cur.segs); setSegs(cur.redo.pop()); wv.setSel(null); cur.sel = null; updateEditUI(); }

function updateEditUI() {
  if (!cur) return;
  $('bUndo').disabled = !cur.undo.length; $('bRedo').disabled = !cur.redo.length;
  const hasSel = !!cur.sel && cur.sel.b - cur.sel.a > 0;
  $('bDel').disabled = !hasSel; $('bTrim').disabled = !hasSel;
}

wv.cb.seek = (p) => { cur.head = p; if (player.playing) startPlay(p); else updateTc(); };
wv.cb.select = (s) => { cur.sel = s; updateEditUI(); };
wv.cb.toggleSil = (i) => { if (!cur.sil) return; cur.sil[i].on = !cur.sil[i].on; wv.setSilences(cur.sil); silSummary(); };

function delSel() { if (!cur || !cur.sel) return; const { a, b } = cur.sel; cur.sel = null; wv.setSel(null); cur.head = a; wv.setHead(a); commit(EDL.deleteRange(cur.segs, a, b)); updateTc(); }
function trimSel() { if (!cur || !cur.sel) return; const { a, b } = cur.sel; cur.sel = null; wv.setSel(null); cur.head = 0; wv.setHead(0); commit(EDL.trim(cur.segs, a, b)); requestAnimationFrame(() => wv.fit()); updateTc(); }
function splitAt() {
  if (!cur) return;
  const p = Math.round(player.playing ? player.position() : cur.head);
  const s = EDL.split(cur.segs, p);
  if (s.length === cur.segs.length) { toast('El cabezal ya está en un corte'); return; }
  commit(s); toast('Dividido en ' + fmtTime(p / cur.sr));
}

// ---------- reproducción ----------
function startPlay(from, rate) {
  player.enh = !!(cur.enhReady && $('enhOn').checked);
  player.play(from, cur.total, rate || player.rate || 1);
  $('bPlay').classList.add('on');
  $('rate').textContent = player.rate !== 1 ? player.rate + '×' : '';
}
function stopPlay() {
  const p = player.pause();
  cur.head = Math.min(cur.total, Math.round(p));
  wv.setHead(cur.head);
  $('bPlay').classList.remove('on');
  $('rate').textContent = '';
  updateTc();
}
function togglePlay() {
  if (!cur) return;
  if (player.playing) stopPlay();
  else { const from = cur.head >= cur.total - 10 ? 0 : cur.head; player.rate = 1; startPlay(from, 1); }
}
player.onEnd = () => { $('bPlay').classList.remove('on'); cur.head = cur.total; wv.setHead(cur.head); $('rate').textContent = ''; updateTc(); };

function updateTc() { if (cur) $('tc').textContent = fmtTime((player.playing ? player.position() : cur.head) / cur.sr); }
let lastTc = 0;
(function headLoop(t) {
  requestAnimationFrame(headLoop);
  if (!cur || !player.playing) return;
  const p = player.position();
  wv.setHead(p);
  if (t - lastTc > 50) { lastTc = t; updateTc(); }
})(0);

function seekBy(sec) {
  if (!cur) return;
  const base = player.playing ? player.position() : cur.head;
  const p = Math.max(0, Math.min(cur.total, Math.round(base + sec * cur.sr)));
  cur.head = p; wv.setHead(p);
  if (player.playing) startPlay(p); else updateTc();
}
function faster() {
  if (!cur) return;
  const rates = [1, 1.5, 2];
  if (!player.playing) { startPlay(cur.head, 1); return; }
  const r = rates[(rates.indexOf(player.rate) + 1) % rates.length];
  startPlay(player.position(), r);
}

$('bPlay').onclick = togglePlay;
$('bBack').onclick = () => seekBy(-5);
$('bFwd').onclick = faster;
$('bUndo').onclick = undo; $('bRedo').onclick = redo;
$('bSplit').onclick = splitAt; $('bDel').onclick = delSel; $('bTrim').onclick = trimSel;
$('bZi').onclick = () => wv.zoomAt(0.5, wv.W / 2);
$('bZo').onclick = () => wv.zoomAt(2, wv.W / 2);
$('bFit').onclick = () => wv.fit();
$('edName').addEventListener('change', async () => {
  if (!cur) return;
  const n = $('edName').value.trim(); if (!n) { $('edName').value = cur.meta.name; return; }
  cur.meta.name = n; await DB.putRec(cur.meta); refreshLib();
});

document.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' && e.target.type === 'text' || tag === 'SELECT' || tag === 'TEXTAREA' || $('dlg').open) return;
  if ($('vEdit').hidden || !cur) return;
  const k = e.key, mod = e.ctrlKey || e.metaKey;
  if (mod && (k === 'z' || k === 'Z')) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (mod && (k === 'y' || k === 'Y')) { e.preventDefault(); redo(); return; }
  if (mod && (k === 'a' || k === 'A')) { e.preventDefault(); cur.sel = { a: 0, b: cur.total }; wv.setSel(cur.sel); updateEditUI(); return; }
  if (mod) return;
  switch (k) {
    case ' ': e.preventDefault(); togglePlay(); break;
    case 'k': case 'K': if (player.playing) stopPlay(); break;
    case 'l': case 'L': faster(); break;
    case 'j': case 'J': seekBy(-5); break;
    case 'ArrowLeft': e.preventDefault(); seekBy(e.shiftKey ? -5 : e.altKey ? -0.1 : -1); break;
    case 'ArrowRight': e.preventDefault(); seekBy(e.shiftKey ? 5 : e.altKey ? 0.1 : 1); break;
    case 'Home': seekBy(-1e9); break;
    case 'End': seekBy(1e9); break;
    case 's': case 'S': splitAt(); break;
    case 'Delete': case 'Backspace': e.preventDefault(); delSel(); break;
    case 'Escape': cur.sel = null; wv.setSel(null); updateEditUI(); break;
    case '+': case '=': wv.zoomAt(0.5, wv.W / 2); break;
    case '-': wv.zoomAt(2, wv.W / 2); break;
  }
});

// ---------- pestañas ----------
let activeTab = 'tSil', silHidden = false;
document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
  activeTab = t.dataset.tab;
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  for (const id of ['tSil', 'tEnh', 'tExp']) $(id).hidden = id !== activeTab;
  if (activeTab === 'tSil') { silHidden = false; detectSil(); }
  else { wv.setSilences(null); }
});

// ---------- eliminar silencios ----------
const sv = { thr: null };
const silOpts = () => ({ thr: sv.thr, minSil: +$('sMin').value, keep: +$('sKeep').value, padB: +$('sPadB').value, padA: +$('sPadA').value });
function silLabels() {
  $('vThr').textContent = sv.thr == null ? 'auto' : `${(+$('sThr').value).toFixed(1)} dB`;
  $('vMin').textContent = (+$('sMin').value).toFixed(2) + ' s';
  $('vKeep').textContent = (+$('sKeep').value).toFixed(2) + ' s';
  $('vPadB').textContent = Math.round(+$('sPadB').value * 1000) + ' ms';
  $('vPadA').textContent = Math.round(+$('sPadA').value * 1000) + ' ms';
}
let silT = 0, silSeq = 0;
function detectSil() {
  if (!cur) return;
  silLabels();
  clearTimeout(silT);
  silT = setTimeout(async () => {
    const my = ++silSeq;
    const r = await call('silences', { opts: silOpts() });
    if (my !== silSeq || !cur || activeTab !== 'tSil' || silHidden) return;
    if (sv.thr == null) { $('sThr').value = r.thr.toFixed(1); }
    cur.sil = r.list; cur.silSug = r.suggested;
    wv.setSilences(cur.sil);
    silLabels(); silSummary();
  }, 120);
}
function silSummary() {
  if (!cur || !cur.sil) { $('silSum').textContent = '—'; $('silApply').disabled = true; return; }
  const on = cur.sil.filter(s => s.on);
  const cut = on.reduce((a, s) => a + (s.cutB - s.cutA), 0);
  const before = cur.total / cur.sr;
  $('silSum').innerHTML = `${on.length} de ${cur.sil.length} silencios · ${fmtDur(before)}<span class="arrow">→</span>${fmtDur(before - cut)}`;
  $('silApply').disabled = on.length === 0;
}
$('sThr').addEventListener('input', () => { sv.thr = +$('sThr').value; detectSil(); });
for (const id of ['sMin', 'sKeep', 'sPadB', 'sPadA']) $(id).addEventListener('input', detectSil);
$('silAuto').onclick = () => { sv.thr = null; detectSil(); };
$('silAll').onclick = () => { if (cur && cur.sil) { cur.sil.forEach(s => s.on = true); wv.setSilences(cur.sil); silSummary(); } };
$('silNone').onclick = () => { if (cur && cur.sil) { cur.sil.forEach(s => s.on = false); wv.setSilences(cur.sil); silSummary(); } };
$('silHide').onclick = () => {
  silHidden = !silHidden;
  $('silHide').textContent = silHidden ? 'Mostrar vista previa' : 'Ocultar vista previa';
  if (silHidden) { wv.setSilences(null); cur && (cur.sil = null); silSummary(); } else detectSil();
};
$('silApply').onclick = () => {
  if (!cur || !cur.sil) return;
  const ranges = cur.sil.filter(s => s.on).map(s => [Math.round(s.cutA * cur.sr), Math.round(s.cutB * cur.sr)]);
  if (!ranges.length) return;
  const before = cur.total;
  cur.sel = null; wv.setSel(null);
  commit(EDL.deleteMany(cur.segs, ranges));
  cur.head = 0; wv.setHead(0); updateTc();
  toast(`Silencios eliminados: ${fmtDur(before / cur.sr)} → ${fmtDur(cur.total / cur.sr)}`);
  requestAnimationFrame(() => wv.fit());
};

// ---------- mejora de voz ----------
async function ensureEnh() {
  if (cur.enhReady && cur.enhVer === edlVer) return true;
  busy('Analizando sonoridad…');
  progressCb = (m) => setBar(m.frac);
  try {
    const r = await call('analyze');
    cur.enhReady = true; cur.enhVer = edlVer;
    $('enhInfo').textContent = `Original ${isFinite(r.L1) ? r.L1.toFixed(1) : '—'} LUFS → objetivo −16 LUFS${r.approx ? ' (medición por muestreo)' : ''} · piso de ruido ${cur.floorDb.toFixed(0)} dBFS`;
    return true;
  } catch (e) { toast('Error al analizar: ' + e.message, 4000); return false; }
  finally { unbusy(); }
}
$('enhOn').onchange = async () => {
  if (!cur) return;
  if ($('enhOn').checked) {
    const was = player.playing; const p = was ? player.pause() : cur.head;
    if (!(await ensureEnh())) { $('enhOn').checked = false; return; }
    $('expEnh').checked = true;
    if (was) startPlay(p);
  } else {
    if (player.playing) startPlay(player.position());
  }
};
document.querySelectorAll('#abSeg .seg-b').forEach(b => b.onclick = () => {
  document.querySelectorAll('#abSeg .seg-b').forEach(x => x.classList.toggle('active', x === b));
  player.setAB(b.dataset.ab === '1');
});

// ---------- exportar ----------
let fmt = 'wav24';
const compMime = (() => {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return null;
  for (const [m, ext] of [['audio/mp4;codecs=mp4a.40.2', 'm4a'], ['audio/mp4', 'm4a'], ['audio/webm;codecs=opus', 'webm'], ['audio/webm', 'webm']]) {
    if (MediaRecorder.isTypeSupported(m)) return { m, ext };
  }
  return null;
})();
if (!compMime) $('fmtComp').disabled = true;
const notes = {
  wav24: 'WAV 24 bits sin compresión: máxima calidad para editar o publicar.',
  wav16: 'WAV 16 bits (con dither): compatible con todo.',
  comp: compMime ? `Archivo liviano ${compMime.ext.toUpperCase()} (${compMime.m.startsWith('audio/mp4') ? 'AAC' : 'Opus'}). Se genera en tiempo real: tarda lo mismo que dura el audio.` : 'Este navegador no puede generar audio comprimido.',
};
document.querySelectorAll('#fmtSeg .seg-b').forEach(b => b.onclick = () => {
  fmt = b.dataset.fmt;
  document.querySelectorAll('#fmtSeg .seg-b').forEach(x => x.classList.toggle('active', x === b));
  $('expNote').textContent = notes[fmt];
});
$('expNote').textContent = notes.wav24;

$('btnExport').onclick = async () => {
  if (!cur) return;
  if (player.playing) stopPlay();
  const enh = $('expEnh').checked;
  if (enh && !(await ensureEnh())) return;
  const name = safeName(cur.meta.name);
  try {
    if (fmt === 'comp') return await exportCompressed(name, enh);
    busy('Exportando WAV…');
    progressCb = (m) => { if (m.task === 'exportar') setBar(m.frac); };
    const r = await call('export', { bits: fmt === 'wav16' ? 16 : 24, enh });
    unbusy();
    deliver(r.blob, `${name}.wav`, `Sonoridad ${isFinite(r.lufs) ? r.lufs.toFixed(1) : '—'} LUFS · pico ${r.peakDb.toFixed(1)} dBFS`);
  } catch (e) { unbusy(); toast('Error al exportar: ' + e.message, 5000); }
};

async function exportCompressed(name, enh) {
  if (!compMime) return;
  expPlayer = new Player(engine, { toStream: true });
  expPlayer.gen = 1e6;
  expPlayer.ensure(cur.sr, cur.nch);
  expPlayer.enh = enh; expPlayer.ab = true; expPlayer.applyAB(true);
  const rec = new MediaRecorder(expPlayer.dest.stream, { mimeType: compMime.m, audioBitsPerSecond: 160000 });
  const parts = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) parts.push(e.data); };
  let cancelled = false, iv = 0;
  const finished = new Promise(res => { rec.onstop = res; });
  const stopAll = () => { clearInterval(iv); expPlayer.pause(); if (rec.state !== 'inactive') rec.stop(); };
  busy('Exportando archivo liviano (tiempo real)…', () => { cancelled = true; stopAll(); });
  expPlayer.onEnd = () => setTimeout(stopAll, 250);
  rec.start(1000);
  expPlayer.play(0, cur.total, 1);
  iv = setInterval(() => { setBar(expPlayer.position() / cur.total); $('busyT').textContent = `Exportando archivo liviano… ${fmtDur(expPlayer.position() / cur.sr)} / ${fmtDur(cur.total / cur.sr)}`; }, 250);
  await finished;
  unbusy();
  try { expPlayer.ctx.close(); } catch (e) { /* */ }
  expPlayer = null;
  if (cancelled) { toast('Exportación cancelada'); return; }
  deliver(new Blob(parts, { type: compMime.m.split(';')[0] }), `${name}.${compMime.ext}`, '');
}

async function deliver(blob, filename, info) {
  const mb = (blob.size / 1048576).toFixed(1);
  const file = (() => { try { return new File([blob], filename, { type: blob.type }); } catch (e) { return null; } })();
  const canShare = !!(file && navigator.canShare && navigator.canShare({ files: [file] }));
  const buttons = [{ label: 'Cerrar', v: 0, cls: 'ghost' }];
  if (canShare) buttons.push({ label: 'Compartir', v: 2 });
  buttons.push({ label: 'Descargar', v: 1, cls: 'primary' });
  const r = await dialog({ title: 'Exportación lista', text: `${filename} · ${mb} MB${info ? ' · ' + info : ''}`, buttons });
  if (r.v === 2) { try { await navigator.share({ files: [file], title: filename }); } catch (e) { /* cancelado */ } }
  if (r.v === 1) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

// ---------- arranque ----------
(async () => {
  try {
    await DB.requestPersist();
    await recoverDangling();
    await refreshLib();
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      $('status').textContent = `Almacenamiento: ${(e.usage / 1048576).toFixed(0)} MB usados`;
    }
    silLabels();
  } catch (e) { toast('Error al iniciar: ' + e.message, 5000); }
  window.__ready = true;
})();
window.__app = { call, get cur() { return cur; }, wv, player, openRec, commit, EDL, show };

// ---------- modo sin conexión (service worker) ----------
// Solo en https o localhost; si falla, la app sigue funcionando igual.
if ('serviceWorker' in navigator &&
    (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  const registrarSW = () => {
    try {
      navigator.serviceWorker.register(new URL('./sw.js', import.meta.url), { scope: './' })
        .catch(err => console.warn('Service worker no registrado:', err && err.message || err));
    } catch (err) { console.warn('Service worker no registrado:', err && err.message || err); }
  };
  if (document.readyState === 'complete') registrarSW();
  else window.addEventListener('load', registrarSW, { once: true });
}
