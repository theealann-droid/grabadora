// Reproductor por bloques: pide al worker bloques ya editados (con microfundidos) y los encola sin huecos.
// Con la mejora activa recibe dos versiones (original y procesada) para comparar A/B al instante.
export class Player {
  constructor(engine, opts = {}) {
    this.engine = engine; // { worker, nextReq() }
    this.toStream = !!opts.toStream;
    this.ctx = null; this.sr = 0;
    this.playing = false; this.gen = 0;
    this.rate = 1; this.enh = false; this.ab = true;
    this.out0 = 0; this.t0 = 0; this.total = 0; this.nextOut = 0; this.nextTime = 0;
    this.pending = false; this.sources = [];
    this.onEnd = null;
    this.BLOCK = 8192; this.LOOK = 0.5;
    this.timer = 0;
  }

  ensure(sr, nch) {
    if (this.ctx && this.sr === sr) return;
    if (this.ctx) try { this.ctx.close(); } catch (e) { /* */ }
    try { this.ctx = new AudioContext({ sampleRate: sr, latencyHint: 'playback' }); }
    catch (e) { this.ctx = new AudioContext(); }
    this.sr = sr; this.nch = nch;
    this.gRaw = this.ctx.createGain(); this.gProc = this.ctx.createGain();
    this.dest = this.toStream ? this.ctx.createMediaStreamDestination() : this.ctx.destination;
    this.gRaw.connect(this.dest); this.gProc.connect(this.dest);
    this.applyAB(true);
  }

  applyAB(now) {
    if (!this.ctx) return;
    const on = this.enh && this.ab;
    const t = this.ctx.currentTime;
    if (now) { this.gRaw.gain.value = on ? 0 : 1; this.gProc.gain.value = on ? 1 : 0; return; }
    this.gRaw.gain.setTargetAtTime(on ? 0 : 1, t, 0.008);
    this.gProc.gain.setTargetAtTime(on ? 1 : 0, t, 0.008);
  }

  setAB(on) { this.ab = on; this.applyAB(false); }

  position() {
    if (!this.playing || !this.ctx) return this.out0;
    if (this.t0 === 0) return this.out0;
    const p = this.out0 + Math.max(0, this.ctx.currentTime - this.t0) * this.sr * this.rate;
    return Math.min(p, this.total);
  }

  play(fromOut, total, rate) {
    this.stopSources();
    this.gen++;
    this.rate = rate || 1;
    this.total = total;
    this.out0 = Math.max(0, Math.min(fromOut, total));
    this.nextOut = this.out0; this.t0 = 0; this.nextTime = 0;
    this.pending = false; this.first = true;
    this.playing = true;
    if (this.ctx.state !== 'running') this.ctx.resume();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 30);
    this.tick();
  }

  pause() {
    if (!this.playing) return this.out0;
    const p = this.position();
    this.playing = false; this.gen++;
    clearInterval(this.timer);
    this.stopSources();
    this.out0 = p;
    return p;
  }

  stopSources() {
    for (const s of this.sources) { try { s.stop(); } catch (e) { /* */ } }
    this.sources.length = 0;
  }

  tick() {
    if (!this.playing) return;
    const now = this.ctx.currentTime;
    if (this.t0 && this.position() >= this.total - 1) {
      this.pause(); this.out0 = this.total;
      if (this.onEnd) this.onEnd();
      return;
    }
    if (this.pending || this.nextOut >= this.total) return;
    if (this.t0 && this.nextTime > now + this.LOOK) return;
    this.pending = true;
    const n = Math.min(this.BLOCK, this.total - this.nextOut);
    this.engine.worker.postMessage({ type: 'render', req: 0, gen: this.gen, outStart: this.nextOut, n, reset: this.first, enh: this.enh });
    this.first = false;
    this.nextOut += n;
  }

  onBlock(m) {
    if (m.gen !== this.gen || !this.playing) return;
    this.pending = false;
    const ctx = this.ctx;
    if (!this.t0) { this.t0 = ctx.currentTime + 0.06; this.nextTime = this.t0; }
    if (this.nextTime < ctx.currentTime + 0.005) { // hueco: se reprograma sin perder la sincronía del cabezal
      const d = ctx.currentTime + 0.03 - this.nextTime;
      this.t0 += d; this.nextTime += d;
    }
    const mk = (chs, g) => {
      const b = ctx.createBuffer(chs.length, m.n, this.sr);
      for (let c = 0; c < chs.length; c++) b.copyToChannel(chs[c], c);
      const s = ctx.createBufferSource();
      s.buffer = b; s.playbackRate.value = this.rate;
      s.connect(g); s.start(this.nextTime);
      s.onended = () => { const i = this.sources.indexOf(s); if (i >= 0) this.sources.splice(i, 1); };
      this.sources.push(s);
    };
    mk(m.raw, this.gRaw);
    if (m.proc) mk(m.proc, this.gProc);
    else if (this.enh) this.gRaw.gain.value = 1;
    this.nextTime += m.n / this.sr / this.rate;
    this.tick();
  }
}
