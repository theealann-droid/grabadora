// Codificador WAV PCM propio (16 bits con dither TPDF, 24 bits sin dither). Escritura por bloques.
export class WavWriter {
  constructor(sampleRate, channels, bits) {
    this.sr = sampleRate;
    this.ch = channels;
    this.bits = bits === 24 ? 24 : 16;
    this.parts = [];
    this.frames = 0;
  }

  // channels: array de Float32Array (misma longitud n)
  push(chs, n) {
    const bps = this.bits / 8;
    const buf = new ArrayBuffer(n * this.ch * bps);
    const view = new DataView(buf);
    let o = 0;
    if (this.bits === 16) {
      for (let i = 0; i < n; i++) {
        for (let c = 0; c < this.ch; c++) {
          const x = chs[c][i];
          // TPDF: suma de dos uniformes, amplitud de 1 LSB
          const d = (Math.random() - Math.random());
          let v = Math.round(x * 32767 + d);
          if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
          view.setInt16(o, v, true);
          o += 2;
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        for (let c = 0; c < this.ch; c++) {
          const x = chs[c][i];
          let v = Math.round(x * 8388607);
          if (v > 8388607) v = 8388607; else if (v < -8388608) v = -8388608;
          view.setUint8(o, v & 255);
          view.setUint8(o + 1, (v >> 8) & 255);
          view.setUint8(o + 2, (v >> 16) & 255);
          o += 3;
        }
      }
    }
    this.parts.push(buf);
    this.frames += n;
  }

  header() {
    const bps = this.bits / 8;
    const dataLen = this.frames * this.ch * bps;
    const h = new ArrayBuffer(44);
    const v = new DataView(h);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF');
    v.setUint32(4, 36 + dataLen, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); // PCM
    v.setUint16(22, this.ch, true);
    v.setUint32(24, this.sr, true);
    v.setUint32(28, this.sr * this.ch * bps, true);
    v.setUint16(32, this.ch * bps, true);
    v.setUint16(34, this.bits, true);
    str(36, 'data');
    v.setUint32(40, dataLen, true);
    return h;
  }

  blob() {
    return new Blob([this.header(), ...this.parts], { type: 'audio/wav' });
  }
}
