"""Synthesise the soundtrack from timeline.js cues. No samples, fixed seed.

  python3 audio.py build/sfx.wav
"""
import json, subprocess, sys, wave
from pathlib import Path
import numpy as np

HERE = Path(__file__).resolve().parent
SR = 48000
TL = json.loads(subprocess.check_output(["bun", str(HERE / "timeline.js")]))
DUR = TL["duration"]
N = int(SR * DUR)
rng = np.random.default_rng(20261121)


def t_(d):
    return np.arange(int(SR * d)) / SR


def env_exp(d, tau, attack=0.002):
    t = t_(d)
    a = np.clip(t / attack, 0, 1)
    return a * np.exp(-t / tau)


def lowpass(x, cut):
    """One-pole lowpass; cut may be an array (time-varying)."""
    cut = np.broadcast_to(np.asarray(cut, dtype=float), x.shape)
    a = 1 - np.exp(-2 * np.pi * cut / SR)
    y = np.empty_like(x)
    s = 0.0
    for i in range(len(x)):
        s += a[i] * (x[i] - s)
        y[i] = s
    return y


def highpass(x, cut):
    return x - lowpass(x, cut)


def sine(f, d, phase=0.0):
    f = np.broadcast_to(np.asarray(f, dtype=float), (int(SR * d),))
    return np.sin(2 * np.pi * np.cumsum(f) / SR + phase)


def noise(d):
    return rng.standard_normal(int(SR * d))


# ---------------- voices ----------------
def key(p=1.0):
    d = 0.06
    click = highpass(noise(d), 2500) * env_exp(d, 0.004)
    thock = sine(np.linspace(210, 150, int(SR * d)) * p * rng.uniform(0.92, 1.08), d) * env_exp(d, 0.018)
    return 0.22 * click + 0.35 * thock


def enter(p=1.0):
    d = 0.12
    click = highpass(noise(d), 1800) * env_exp(d, 0.006)
    thock = sine(np.linspace(150, 95, int(SR * d)), d) * env_exp(d, 0.04)
    return 0.3 * click + 0.6 * thock


def soft(p=1.0):
    d = 0.25
    return 0.35 * lowpass(noise(d), 900) * env_exp(d, 0.05, 0.01) + 0.15 * sine(330 * p, d) * env_exp(d, 0.08, 0.01)


def thump(p=1.0):
    d = 0.6
    f = 48 + 80 * np.exp(-t_(d) / 0.06)
    body = sine(f * p, d) * env_exp(d, 0.22, 0.003)
    click = lowpass(noise(d), 3000) * env_exp(d, 0.005)
    return 0.9 * body + 0.12 * click


def whoosh(p=1.0, d=0.75):
    t = t_(d) / d
    shape = np.where(t < 0.62, (t / 0.62) ** 2, np.exp(-(t - 0.62) * 7))
    cut = 250 + 4200 * p * shape
    x = lowpass(lowpass(noise(d), cut), cut * 1.4)
    return 1.1 * x * shape


def rush(p=1.0):
    d = 2.15
    t = t_(d)
    shape = np.clip(t / 2.0, 0, 1) ** 1.6 * np.where(t > 2.0, np.exp(-(t - 2.0) / 0.03), 1)
    x = lowpass(noise(d), 180 + 5200 * shape) * shape * 0.5
    # ticks that speed up with the scrolling log
    for i in range(70):
        ti = 2.0 * (i / 70) ** 0.55
        k = int(ti * SR)
        tk = highpass(noise(0.012), 3000) * env_exp(0.012, 0.002) * (0.08 + 0.12 * ti / 2)
        x[k:k + len(tk)] += tk[: len(x) - k]
    return x


def pluck(p=1.0):
    d = 0.9
    f = 196 * p
    e = env_exp(d, 0.28, 0.003)
    return (sine(f, d) + 0.35 * sine(2 * f, d) * env_exp(d, 0.1) + 0.12 * sine(3.01 * f, d) * env_exp(d, 0.05)) * e * 0.45


def glass(p=1.0):
    d = 0.3
    f = 2100 * p * rng.uniform(0.97, 1.03)
    return (sine(f, d) + 0.3 * sine(f * 2.76, d)) * env_exp(d, 0.06, 0.001) * 0.25


def lock(p=1.0):
    d = 0.6
    return 0.7 * thump(1.3)[: int(SR * d)] +0.35 * (sine(1320, d) + 0.5 * sine(1980, d)) * env_exp(d, 0.18) + 0.15 * highpass(noise(d), 4000) * env_exp(d, 0.004)


def fall(p=1.0):
    d = 1.1
    t = t_(d) / d
    cut = 3200 * (1 - t) ** 1.5 + 200
    shape = np.sin(np.pi * np.clip(t, 0, 1)) ** 1.5
    return 0.5 * lowpass(highpass(noise(d), 300), cut) * shape


def ding(p=1.0):
    d = 1.8
    f = 880 * p
    e = env_exp(d, 0.45, 0.004)
    return (sine(f, d) + 0.22 * sine(2 * f, d) * env_exp(d, 0.2) + 0.08 * sine(2.98 * f, d) * env_exp(d, 0.1) + 0.5 * sine(f * 1.003, d)) * e * 0.28


def swell(p=1.0):
    d = 2.6
    t = t_(d)
    e = np.where(t < 0.35, (t / 0.35) ** 2, np.exp(-(t - 0.35) / 0.7))
    tone = sine(110, d) + 0.6 * sine(164.8, d) + 0.35 * sine(220.4, d) + 0.18 * sine(329.6, d)
    hit = np.zeros_like(t)
    k = int(0.35 * SR)
    th = thump(0.9)
    hit[k:k + len(th)] = th[: len(hit) - k]
    return 0.3 * tone * e + 0.7 * hit


def deny(p=1.0):
    d = 0.9
    thud = sine(np.linspace(95, 48, int(SR * d)), d) * env_exp(d, 0.22, 0.002)
    buzz = (sine(196, d) + sine(207.7, d)) * env_exp(d, 0.12, 0.004)
    return 0.9 * thud + 0.28 * buzz + 0.2 * lowpass(noise(d), 900) * env_exp(d, 0.02)


def line(p=1.0):
    d = 0.03
    return 0.3 * highpass(noise(d), 2500 * p) * env_exp(d, 0.004) + 0.12 * sine(1700 * p, d) * env_exp(d, 0.006)


def roll(p=1.0):
    d = 1.0
    x = np.zeros(int(SR * d))
    n = 26
    for i in range(n):
        u = i / (n - 1)
        ti = 0.9 * (0.5 - 0.5 * np.cos(np.pi * u))
        f = 2600 - 1700 * u
        tk = sine(f, 0.03) * env_exp(0.03, 0.006) * 0.22
        k = int(ti * SR)
        x[k:k + len(tk)] += tk[: len(x) - k]
    return x


def pop(p=1.0):
    d = 0.12
    return sine(np.linspace(520, 980, int(SR * d)) * p, d) * env_exp(d, 0.03, 0.002) * 0.45


def thunk(p=1.0):
    d = 0.5
    body = sine(np.linspace(110, 62, int(SR * d)), d) * env_exp(d, 0.12, 0.002)
    return 0.9 * body + 0.25 * lowpass(noise(d), 1200) * env_exp(d, 0.02)


def chord(p=1.0):
    d = 3.2
    e = env_exp(d, 1.1, 0.03)
    freqs = [220.0, 277.18, 329.63, 440.0, 493.88, 659.25]
    amps = [1, 0.7, 0.6, 0.45, 0.25, 0.15]
    x = sum(a * (sine(f, d) + 0.5 * sine(f * 1.004, d)) for f, a in zip(freqs, amps))
    hit = np.zeros(int(SR * d))
    th = thump(0.8)
    hit[: len(th)] = th
    return 0.16 * x * e + 0.5 * hit


VOICES = dict(key=key, enter=enter, soft=soft, thump=thump, whoosh=whoosh, rush=rush, pluck=pluck, glass=glass,
              lock=lock, fall=fall, ding=ding, swell=swell, line=line, roll=roll, pop=pop, thunk=thunk, chord=chord, deny=deny)
TRIM = dict(whoosh=0.32, rush=0.5, key=0.8)  # transitions sit under the hero moments
PAN = dict(key=0.12, glass=0.35, line=0.2, pluck=0.25)


def place(buf, x, t, gain, pan):
    k = int(round(t * SR))
    if k >= buf.shape[1]:
        return
    x = x[: buf.shape[1] - k] * gain
    l, r = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
    buf[0, k:k + len(x)] += x * l * 1.414
    buf[1, k:k + len(x)] += x * r * 1.414


def bed():
    """Quiet low drone under everything, swelling at the reveal and the end."""
    t = np.arange(N) / SR
    at = TL["at"]
    lvl = np.interp(t, [0, 1.0, at["wipeStage"], at["wipeStage"] + 2.0, at["wipePaper"], at["wordK"], DUR - 0.6, DUR],
                    [0, 0.5, 0.6, 0.5, 0.6, 1.0, 0.9, 0])
    lfo = 0.85 + 0.15 * np.sin(2 * np.pi * 0.11 * t)
    x = (np.sin(2 * np.pi * 55 * t) + 0.5 * np.sin(2 * np.pi * 110.3 * t) + 0.22 * np.sin(2 * np.pi * 164.9 * t)
         + 0.08 * np.sin(2 * np.pi * 329.4 * t))
    return 0.05 * x * lvl * lfo


def reverb(x, secs=1.1, mix=0.16):
    n = int(SR * secs)
    ir = rng.standard_normal(n) * np.exp(-np.arange(n) / (SR * secs / 6))
    ir = lowpass(ir, 5000)
    ir /= np.sqrt(np.sum(ir ** 2))
    L = len(x) + n
    nfft = 1 << (L - 1).bit_length()
    wet = np.fft.irfft(np.fft.rfft(x, nfft) * np.fft.rfft(ir, nfft), nfft)[: len(x)]
    return x + mix * wet


def main(dst):
    buf = np.zeros((2, N))
    for c in TL["cues"]:
        v = VOICES[c["s"]](c["p"])
        pan = PAN.get(c["s"], 0.0) * float(rng.uniform(-1, 1))
        place(buf, v, c["t"], c["g"] * TRIM.get(c["s"], 1.0), pan)
    for ch in range(2):
        buf[ch] += bed()
        buf[ch] = reverb(buf[ch])
    buf = np.tanh(buf * 1.2) / np.tanh(1.2)
    buf *= 0.89 / np.max(np.abs(buf))
    fade = int(0.5 * SR)
    buf[:, -fade:] *= np.linspace(1, 0, fade)
    pcm = (buf.T * 32767).astype("<i2")
    with wave.open(dst, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    print("wrote", dst, f"{N / SR:.3f}s")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else str(HERE / "build" / "sfx.wav"))
