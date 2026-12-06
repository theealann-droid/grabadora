"""Genera prueba.wav (voz simulada + silencios conocidos) y replica en Python la detección de silencios de dsp.js."""
import numpy as np, wave, json, sys
sr = 48000
rng = np.random.default_rng(7)
dur = 20.0
n = int(sr * dur)
x = rng.normal(0, 1, n) * 10 ** (-60 / 20)  # piso de ruido ~ -60 dBFS RMS
bursts = [(0.5, 3.0), (3.3, 6.0), (6.8, 9.0), (10.5, 13.0), (15.0, 19.0)]
t = np.arange(n) / sr
for a, b in bursts:
    i0, i1 = int(a * sr), int(b * sr)
    tt = t[i0:i1]
    f0 = 140 + 20 * np.sin(2 * np.pi * 0.7 * tt)
    ph = 2 * np.pi * np.cumsum(f0) / sr
    v = sum(np.sin(k * ph) / k for k in range(1, 8))
    v += rng.normal(0, 0.3, len(tt))
    env = 0.55 + 0.45 * np.sin(2 * np.pi * 4.0 * tt) ** 2  # sílabas, nunca baja a cero
    fade = np.minimum(1, np.minimum((tt - a) / 0.01, (b - tt) / 0.01))
    v = v * env * fade
    v *= 10 ** (-20 / 20) / np.sqrt(np.mean(v ** 2))
    x[i0:i1] += v
pcm = np.clip(np.round(x * 32767), -32768, 32767).astype('<i2')
with wave.open('prueba.wav', 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm.tobytes())

# Réplica del algoritmo JS (ventanas 10 ms, histéresis 3 dB)
y = pcm.astype(np.float64) / 32767 if False else pcm.astype(np.float64) / 32768
win = round(sr * 0.01)
nw = int(np.ceil(len(y) / win))
db = np.empty(nw)
for w_ in range(nw):
    seg = y[w_ * win:(w_ + 1) * win]
    ms = np.mean(seg ** 2)
    db[w_] = 10 * np.log10(ms) if ms > 1e-12 else -120
thr = np.sort(db.astype(np.float32))[int(np.floor(0.10 * (nw - 1)))] + 6
o = dict(minSil=0.5, keep=0.25, padB=0.05, padA=0.05)
res = []; ins = False; st = 0
def close(e):
    a, b = st * 0.01, e * 0.01
    if b - a >= o['minSil']:
        kt = max(o['keep'], o['padB'] + o['padA']); ex = kt - (o['padB'] + o['padA'])
        ca, cb = a + o['padB'] + ex / 2, b - o['padA'] - ex / 2
        if cb - ca >= 0.02: res.append([round(a, 2), round(b, 2), round(ca, 3), round(cb, 3)])
for w_ in range(nw):
    v = db[w_]
    if not ins:
        if v < thr: ins = True; st = w_
    elif v >= thr + 3:
        ins = False; close(w_)
if ins: close(nw)
print(json.dumps({'thr': round(float(thr), 2), 'silencios': res}))
