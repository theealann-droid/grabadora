// Grabación: getUserMedia -> AudioWorklet (PCM Float32) -> lotes de ~3 s en IndexedDB.
import { newId, putRec, putChunk } from './storage.js';

export async function listMics() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter(d => d.kind === 'audioinput');
}

export async function unlockLabels() {
  // Las etiquetas de los dispositivos solo aparecen tras conceder permiso.
  const s = await navigator.mediaDevices.getUserMedia({ audio: true });
  s.getTracks().forEach(t => t.stop());
}

export class Recorder {
  constructor() {
    this.state = 'idle';
    this.cols = 900; // columnas de la onda en vivo (anillo de min/max)
    this.wmin = new Float32Array(this.cols);
    this.wmax = new Float32Array(this.cols);
    this.wpos = 0;
    this.peak = 0; this.rms = 0; this.hold = 0; this.holdT = 0; this.clip = false;
    this.frames = 0;
    this.onSaved = null; this.onError = null;
  }

  // Abre el micrófono en modo monitor (medidor activo, sin guardar).
  async open(deviceId, opt) {
    const audio = {
      echoCancellation: !!opt.ec, noiseSuppression: !!opt.ns, autoGainControl: !!opt.agc,
      channelCount: { ideal: 1 },
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    const tr = this.stream.getAudioTracks()[0];
    const set = tr.getSettings ? tr.getSettings() : {};
    try { this.ctx = new AudioContext(set.sampleRate ? { sampleRate: set.sampleRate, latencyHint: 'interactive' } : { latencyHint: 'interactive' }); }
    catch (e) { this.ctx = new AudioContext(); }
    await this.ctx.audioWorklet.addModule(new URL('./recorder-worklet.js', import.meta.url));
    this.sr = this.ctx.sampleRate;
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'rec-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    this.mute = this.ctx.createGain(); this.mute.gain.value = 0;
    this.src.connect(this.node); this.node.connect(this.mute); this.mute.connect(this.ctx.destination);
    this.node.port.onmessage = (e) => this.onBlock(e.data);
    if (this.ctx.state !== 'running') await this.ctx.resume();
    this.device = tr.label || '';
    this.state = 'monitor';
  }

  async record(name) {
    if (this.state !== 'monitor') return;
    this.batch = new Float32Array(Math.round(this.sr * 3));
    this.bpos = 0; this.chunkIdx = 0; this.frames = 0; this.clip = false; this.hold = 0;
    this.saving = Promise.resolve();
    this.id = newId();
    this.meta = { id: this.id, name, created: Date.now(), sampleRate: this.sr, channels: 1, length: 0, status: 'grabando', edl: null, device: this.device };
    await putRec(this.meta);
    if (this.ctx.state !== 'running') await this.ctx.resume();
    this.state = 'rec';
    this.onHide = () => { if (document.visibilityState === 'hidden') this.flushBatch(); };
    document.addEventListener('visibilitychange', this.onHide);
  }

  onBlock(d) {
    const b = d.buf, n = b.length;
    // medidor (sin crear objetos)
    this.peak = d.peak; this.rms = d.rms;
    const now = performance.now();
    if (d.peak >= this.hold || now - this.holdT > 1500) { this.hold = d.peak; this.holdT = now; }
    if (d.peak >= 0.989) this.clip = true; // ~ -0.1 dBFS
    // onda en vivo: 4 columnas por bloque
    const step = n >> 2 || n;
    for (let s = 0; s < n; s += step) {
      let lo = 0, hi = 0;
      const e = Math.min(n, s + step);
      for (let i = s; i < e; i++) { const x = b[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
      this.wmin[this.wpos] = d.active && this.state === 'rec' ? lo : lo * 0.3;
      this.wmax[this.wpos] = d.active && this.state === 'rec' ? hi : hi * 0.3;
      this.wpos = (this.wpos + 1) % this.cols;
    }
    if (this.state !== 'rec' || !d.active) return;
    let off = 0;
    while (off < n) {
      const k = Math.min(n - off, this.batch.length - this.bpos);
      this.batch.set(b.subarray(off, off + k), this.bpos);
      this.bpos += k; off += k;
      if (this.bpos === this.batch.length) this.flushBatch();
    }
    this.frames += n;
  }

  flushBatch() {
    if (!this.bpos) return this.saving;
    const data = this.batch.slice(0, this.bpos);
    this.bpos = 0;
    const idx = this.chunkIdx++;
    this.meta.length += data.length;
    const meta = { ...this.meta };
    this.saving = this.saving.then(() => putChunk(this.id, idx, [data])).then(() => putRec(meta))
      .then(() => { if (this.onSaved) this.onSaved(meta); })
      .catch(err => { if (this.onError) this.onError(err); });
    return this.saving;
  }

  pause() { if (this.state === 'rec') { this.state = 'paused'; this.node.port.postMessage({ cmd: 'pause' }); this.flushBatch(); } }
  resume() { if (this.state === 'paused') { this.state = 'rec'; this.node.port.postMessage({ cmd: 'resume' }); } }
  resetClip() { this.clip = false; }

  async close() {
    if (this.state === 'rec' || this.state === 'paused') await this.stop();
    if (this.state === 'idle') return;
    this.state = 'idle';
    this.stream.getTracks().forEach(t => t.stop());
    try { this.node.port.onmessage = null; this.src.disconnect(); this.node.disconnect(); await this.ctx.close(); } catch (e) { /* */ }
  }

  // Termina la toma y vuelve a modo monitor.
  async stop() {
    if (this.state !== 'rec' && this.state !== 'paused') return null;
    this.node.port.postMessage({ cmd: 'flush' });
    await new Promise(r => setTimeout(r, 80));
    this.state = 'stopping';
    await this.flushBatch();
    this.meta.status = 'lista';
    await putRec(this.meta);
    document.removeEventListener('visibilitychange', this.onHide);
    this.state = 'monitor';
    this.node.port.postMessage({ cmd: 'resume' });
    return { ...this.meta };
  }

  seconds() { return this.frames / (this.sr || 48000); }
}
