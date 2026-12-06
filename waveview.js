// Vista de forma de onda: capa de onda (se redibuja solo si cambia vista/EDL) + capa superpuesta
// (cabezal y selección, barata). Un único bucle rAF con banderas "dirty"; tamaños cacheados por ResizeObserver.
import { rangeMinMax } from './dsp.js';
import { locate } from './edl.js';

const RULER = 24;
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

export class WaveView {
  constructor(root, overviewRoot) {
    this.root = root;
    this.cw = document.createElement('canvas'); this.cw.className = 'wv-wave';
    this.co = document.createElement('canvas'); this.co.className = 'wv-over';
    root.append(this.cw, this.co);
    this.ov = document.createElement('canvas'); this.ov.className = 'ov-wave';
    this.ovWin = document.createElement('div'); this.ovWin.className = 'ov-win';
    this.ovHead = document.createElement('div'); this.ovHead.className = 'ov-head';
    overviewRoot.append(this.ov, this.ovWin, this.ovHead);
    this.ovRoot = overviewRoot;
    this.peaks = null; this.segs = []; this.cum = new Float64Array(1); this.total = 0; this.sr = 48000;
    this.vs = 0; this.spp = 512; this.sel = null; this.head = 0; this.sil = null; this.follow = true;
    this.W = 1; this.H = 1; this.dpr = 1; this.oW = 1; this.oH = 1;
    this.dW = true; this.dO = true; this.dOv = true;
    this.mm = new Float32Array(2);
    this.cb = { seek() {}, select() {}, toggleSil() {}, view() {} };
    this.ptr = new Map(); this.drag = null;
    this.colors();
    this.bind();
    const ro = new ResizeObserver(() => this.layout());
    ro.observe(root); ro.observe(overviewRoot);
    this.layout();
    const loop = () => { this.frame(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  colors() {
    this.C = {
      wave: css('--wave') || '#9db4d6', waveHi: css('--wave-hi') || '#d6e4ff', acc: css('--acc') || '#6aa7ff',
      sil: css('--sil') || 'rgba(255,120,110,.32)', silOff: css('--sil-off') || 'rgba(160,170,190,.18)',
      grid: 'rgba(255,255,255,.06)', text: 'rgba(220,228,245,.62)', join: 'rgba(255,255,255,.28)',
    };
  }

  layout() {
    const r = this.root.getBoundingClientRect();
    const o = this.ovRoot.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.W = Math.max(1, Math.round(r.width)); this.H = Math.max(1, Math.round(r.height));
    this.oW = Math.max(1, Math.round(o.width)); this.oH = Math.max(1, Math.round(o.height));
    for (const c of [this.cw, this.co]) { c.width = this.W * this.dpr; c.height = this.H * this.dpr; }
    this.ov.width = this.oW * this.dpr; this.ov.height = this.oH * this.dpr;
    this.left = r.left;
    this.clampView();
    this.dW = this.dO = this.dOv = true;
  }

  setData(peaks, sr) { this.peaks = peaks; this.sr = sr; this.dW = this.dOv = true; }
  setEdl(segs, cum, total) {
    this.segs = segs; this.cum = cum; this.total = total;
    if (this.sel) { this.sel.a = Math.min(this.sel.a, total); this.sel.b = Math.min(this.sel.b, total); if (this.sel.b - this.sel.a < 1) this.sel = null; }
    this.head = Math.min(this.head, total);
    this.clampView(); this.dW = this.dO = this.dOv = true;
  }
  fit() { this.spp = Math.max(16, this.total / Math.max(1, this.W)); this.vs = 0; this.dW = this.dO = true; this.cb.view(); }
  setSel(s) { this.sel = s; this.dO = true; }
  setHead(p) {
    this.head = p; this.dO = true;
    if (this.follow) {
      const x = (p - this.vs) / this.spp;
      if (x > this.W * 0.92 || x < 0) { this.vs = p - this.W * 0.08 * this.spp; this.clampView(); this.dW = true; }
    }
  }
  setSilences(list) { this.sil = list; this.dW = true; }

  clampView() {
    const maxSpp = Math.max(16, this.total / Math.max(1, this.W) * 1.05);
    this.spp = Math.min(maxSpp, Math.max(16, this.spp));
    const maxVs = Math.max(0, this.total - this.W * this.spp);
    this.vs = Math.min(maxVs, Math.max(0, this.vs));
  }

  zoomAt(factor, x) {
    const anchor = this.vs + x * this.spp;
    this.spp *= factor;
    this.clampView();
    this.vs = anchor - x * this.spp;
    this.clampView();
    this.dW = this.dO = true; this.cb.view();
  }

  xOf(p) { return (p - this.vs) / this.spp; }
  pOf(x) { return Math.max(0, Math.min(this.total, Math.round(this.vs + x * this.spp))); }

  frame() {
    if (this.dW) { this.dW = false; this.drawWave(); this.dOv = true; }
    if (this.dO) { this.dO = false; this.drawOver(); }
    if (this.dOv) { this.dOv = false; this.drawOverview(); }
  }

  // ---------- dibujo ----------
  drawWave() {
    const g = this.cw.getContext('2d'), d = this.dpr, W = this.W, H = this.H, C = this.C;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!this.peaks || !this.total) return;
    const top = RULER, h = H - RULER, mid = top + h / 2, amp = h / 2 - 6;
    // regla
    const secPerPx = this.spp / this.sr;
    const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
    let step = steps[steps.length - 1];
    for (const s of steps) if (s / secPerPx >= 90) { step = s; break; }
    g.font = '11px system-ui, -apple-system, Segoe UI, sans-serif';
    g.textBaseline = 'middle';
    const t0 = this.vs / this.sr, t1 = (this.vs + W * this.spp) / this.sr;
    for (let t = Math.floor(t0 / step) * step; t <= t1; t += step) {
      const x = Math.round((t * this.sr - this.vs) / this.spp) + 0.5;
      g.fillStyle = C.grid; g.fillRect(x, top, 1, h);
      g.fillStyle = C.text; g.fillText(fmtRuler(t, step), x + 4, RULER / 2);
      g.fillStyle = 'rgba(255,255,255,.18)'; g.fillRect(x, RULER - 7, 1, 7);
    }
    g.fillStyle = 'rgba(255,255,255,.08)'; g.fillRect(0, RULER - 1, W, 1);
    g.fillStyle = 'rgba(255,255,255,.07)'; g.fillRect(0, Math.round(mid), W, 1);
    // silencios detectados
    if (this.sil) {
      for (const s of this.sil) {
        const xa = this.xOf(s.cutA * this.sr), xb = this.xOf(s.cutB * this.sr);
        if (xb < 0 || xa > W) continue;
        g.fillStyle = s.on ? C.sil : C.silOff;
        g.fillRect(xa, top, Math.max(1, xb - xa), h);
        g.fillStyle = s.on ? 'rgba(255,140,130,.85)' : 'rgba(180,190,210,.5)';
        g.fillRect(xa, top, Math.max(1, xb - xa), 3);
      }
    }
    // onda
    const grad = g.createLinearGradient(0, top, 0, H);
    grad.addColorStop(0, C.waveHi); grad.addColorStop(0.5, C.wave); grad.addColorStop(1, C.waveHi);
    g.fillStyle = grad;
    const segs = this.segs, cum = this.cum, mm = this.mm;
    let k = locate(cum, this.vs);
    for (let x = 0; x < W && k >= 0; x++) {
      const a = this.vs + x * this.spp, b = a + this.spp;
      if (a >= this.total) break;
      while (k < segs.length - 1 && cum[k + 1] <= a) k++;
      let lo = 0, hi = 0, kk = k;
      let pa = a;
      while (kk < segs.length && pa < b && cum[kk] < this.total) {
        const se = Math.min(b, cum[kk + 1]);
        rangeMinMax(this.peaks, segs[kk][0] + (pa - cum[kk]), segs[kk][0] + (se - cum[kk]), mm);
        if (mm[0] < lo) lo = mm[0]; if (mm[1] > hi) hi = mm[1];
        pa = se; if (pa >= cum[kk + 1]) kk++; else break;
      }
      const y0 = mid - hi * amp, y1 = mid - lo * amp;
      g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
    // uniones (cortes y divisiones)
    g.fillStyle = C.join;
    for (let i = 1; i < segs.length; i++) {
      const x = this.xOf(cum[i]);
      if (x < 0 || x > W) continue;
      g.fillRect(Math.round(x), top, 1, h);
      g.beginPath(); g.moveTo(x - 4, top); g.lineTo(x + 4, top); g.lineTo(x, top + 6); g.fill();
    }
  }

  drawOver() {
    const g = this.co.getContext('2d'), d = this.dpr, W = this.W, H = this.H, C = this.C;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!this.total) return;
    if (this.sel) {
      const xa = this.xOf(this.sel.a), xb = this.xOf(this.sel.b);
      g.fillStyle = 'rgba(106,167,255,.20)';
      g.fillRect(xa, RULER, xb - xa, H - RULER);
      g.fillStyle = C.acc;
      g.fillRect(Math.round(xa) - 1, RULER, 2, H - RULER);
      g.fillRect(Math.round(xb) - 1, RULER, 2, H - RULER);
      // tiradores táctiles
      for (const x of [xa, xb]) {
        g.beginPath(); g.roundRect ? g.roundRect(x - 9, H - 34, 18, 28, 6) : g.rect(x - 9, H - 34, 18, 28); g.fill();
        g.fillStyle = 'rgba(10,14,24,.7)'; g.fillRect(x - 3, H - 26, 1, 12); g.fillRect(x + 2, H - 26, 1, 12); g.fillStyle = C.acc;
      }
    }
    const x = Math.round(this.xOf(this.head));
    if (x >= -2 && x <= W + 2) {
      g.fillStyle = '#ffffff';
      g.fillRect(x - 1, RULER, 2, H - RULER);
      g.beginPath(); g.moveTo(x - 7, 2); g.lineTo(x + 7, 2); g.lineTo(x + 7, 12); g.lineTo(x, RULER - 2); g.lineTo(x - 7, 12); g.closePath(); g.fill();
    }
    // ventana visible en la vista general (solo transform)
    const ow = this.oW;
    const wa = this.vs / this.total * ow, wb = Math.min(this.total, this.vs + W * this.spp) / this.total * ow;
    this.ovWin.style.transform = `translateX(${wa}px) scaleX(${Math.max(4, wb - wa) / 100})`;
    this.ovHead.style.transform = `translateX(${this.head / this.total * ow}px)`;
  }

  drawOverview() {
    const g = this.ov.getContext('2d'), d = this.dpr, W = this.oW, H = this.oH;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!this.peaks || !this.total) return;
    const spp = this.total / W, mid = H / 2, mm = this.mm;
    g.fillStyle = 'rgba(160,185,225,.55)';
    let k = 0;
    for (let x = 0; x < W; x++) {
      const a = x * spp, b = a + spp;
      while (k < this.segs.length - 1 && this.cum[k + 1] <= a) k++;
      const se = Math.min(b, this.cum[k + 1]);
      rangeMinMax(this.peaks, this.segs[k][0] + (a - this.cum[k]), this.segs[k][0] + (se - this.cum[k]), mm);
      const y0 = mid - mm[1] * (mid - 2), y1 = mid - mm[0] * (mid - 2);
      g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
    this.dO = true;
  }

  // ---------- interacción ----------
  bind() {
    const el = this.co;
    el.addEventListener('pointerdown', e => this.down(e));
    el.addEventListener('pointermove', e => this.move(e), { passive: true });
    el.addEventListener('pointerup', e => this.up(e), { passive: true });
    el.addEventListener('pointercancel', e => this.up(e, true), { passive: true });
    el.addEventListener('dblclick', e => this.dbl(e));
    // no pasivo: Ctrl+rueda debe evitar el zoom de la página
    el.addEventListener('wheel', e => {
      e.preventDefault();
      const x = e.clientX - this.left;
      if (e.ctrlKey || e.metaKey) this.zoomAt(Math.exp(e.deltaY * 0.01), x);
      else {
        const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        this.vs += dx * this.spp; this.clampView(); this.dW = this.dO = true; this.cb.view();
      }
    }, { passive: false });
    const ovMove = e => {
      const r = this.ovRoot.getBoundingClientRect();
      const p = (e.clientX - r.left) / r.width * this.total;
      this.vs = p - this.W * this.spp / 2; this.clampView(); this.dW = this.dO = true; this.cb.view();
    };
    this.ovRoot.addEventListener('pointerdown', e => { this.ovRoot.setPointerCapture(e.pointerId); this.ovDrag = true; ovMove(e); });
    this.ovRoot.addEventListener('pointermove', e => { if (this.ovDrag) ovMove(e); }, { passive: true });
    this.ovRoot.addEventListener('pointerup', () => { this.ovDrag = false; }, { passive: true });
    this.ovRoot.addEventListener('pointercancel', () => { this.ovDrag = false; }, { passive: true });
  }

  down(e) {
    if (!this.total) return;
    this.left = this.root.getBoundingClientRect().left; // una vez por gesto, no por frame
    this.co.setPointerCapture(e.pointerId);
    this.ptr.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.ptr.size === 2) {
      const [p1, p2] = [...this.ptr.values()];
      this.drag = { mode: 'pinch', d0: Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1, cx0: (p1.x + p2.x) / 2 - this.left, spp0: this.spp, vs0: this.vs, selBackup: this.drag && this.drag.selBackup };
      if (this.drag.selBackup !== undefined) this.sel = this.drag.selBackup;
      this.dO = true;
      return;
    }
    if (this.ptr.size > 2) return;
    const x = e.clientX - this.left;
    const tol = e.pointerType === 'touch' ? 24 : 9;
    let mode = 'select', fixed = this.pOf(x);
    if (this.sel) {
      const xa = this.xOf(this.sel.a), xb = this.xOf(this.sel.b);
      if (Math.abs(x - xa) <= tol) { mode = 'handle'; fixed = this.sel.b; }
      else if (Math.abs(x - xb) <= tol) { mode = 'handle'; fixed = this.sel.a; }
    }
    this.drag = { mode, fixed, x0: x, moved: false, selBackup: this.sel ? { ...this.sel } : null };
  }

  move(e) {
    if (!this.ptr.has(e.pointerId) || !this.drag) return;
    this.ptr.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const dr = this.drag;
    if (dr.mode === 'pinch') {
      if (this.ptr.size < 2) return;
      const [p1, p2] = [...this.ptr.values()];
      const dd = Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1;
      const cx = (p1.x + p2.x) / 2 - this.left;
      const anchor = dr.vs0 + dr.cx0 * dr.spp0;
      this.spp = dr.spp0 * dr.d0 / dd; this.clampView();
      this.vs = anchor - cx * this.spp; this.clampView();
      this.dW = this.dO = true; this.cb.view();
      return;
    }
    const x = e.clientX - this.left;
    if (!dr.moved && Math.abs(x - dr.x0) < 5) return;
    dr.moved = true;
    const p = this.pOf(x);
    const a = Math.min(p, dr.fixed), b = Math.max(p, dr.fixed);
    this.sel = b - a > 0 ? { a, b } : null;
    this.dO = true;
    this.cb.select(this.sel);
  }

  up(e, cancel) {
    if (!this.ptr.has(e.pointerId)) return;
    this.ptr.delete(e.pointerId);
    const dr = this.drag;
    if (!dr) return;
    if (dr.mode === 'pinch') { if (this.ptr.size === 0) this.drag = null; return; }
    this.drag = null;
    if (cancel) return;
    if (!dr.moved) {
      const x = e.clientX - this.left;
      const p = this.pOf(x);
      if (this.sil) {
        const t = p / this.sr;
        const i = this.sil.findIndex(s => t >= s.cutA && t <= s.cutB);
        if (i >= 0) { this.cb.toggleSil(i); return; }
      }
      this.sel = null; this.cb.select(null);
      this.head = p; this.dO = true; this.cb.seek(p);
    }
  }

  dbl(e) {
    const p = this.pOf(e.clientX - this.left);
    const k = locate(this.cum, p);
    if (k < 0) return;
    this.sel = { a: this.cum[k], b: this.cum[k + 1] }; this.dO = true; this.cb.select(this.sel);
  }
}

function fmtRuler(t, step) {
  const m = Math.floor(t / 60), s = t - m * 60;
  if (step < 1) return `${m}:${s.toFixed(step < 0.1 ? 2 : 1).padStart(step < 0.1 ? 5 : 4, '0')}`;
  return `${m}:${String(Math.round(s)).padStart(2, '0')}`;
}
