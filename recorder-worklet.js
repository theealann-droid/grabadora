// Captura PCM Float32 sin pérdida (mezcla a mono) en bloques de 2048 muestras.
class RecCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 2048;
    this.buf = new Float32Array(this.size);
    this.pos = 0;
    this.peak = 0;
    this.sq = 0;
    this.active = true;
    this.port.onmessage = (e) => {
      if (e.data && e.data.cmd === 'pause') this.active = false;
      if (e.data && e.data.cmd === 'resume') this.active = true;
      if (e.data && e.data.cmd === 'flush') this.flush();
    };
  }
  flush() {
    if (this.pos === 0) return;
    const out = this.buf.slice(0, this.pos);
    this.port.postMessage({ buf: out, peak: this.peak, rms: Math.sqrt(this.sq / this.pos), active: this.active }, [out.buffer]);
    this.pos = 0; this.peak = 0; this.sq = 0;
  }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length) return true;
    const n = inp[0].length, nch = inp.length;
    for (let i = 0; i < n; i++) {
      let x = 0;
      for (let c = 0; c < nch; c++) x += inp[c][i];
      x /= nch;
      this.buf[this.pos++] = x;
      const a = x < 0 ? -x : x;
      if (a > this.peak) this.peak = a;
      this.sq += x * x;
      if (this.pos === this.size) this.flush();
    }
    return true;
  }
}
registerProcessor('rec-capture', RecCapture);
