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


def tick(p=1.0):
    d = 0.3
    body = sine(np.linspace(110, 62, int(SR * d)) * p, d) * env_exp(d, 0.07, 0.002)
    return 0.6 * body + 0.14 * highpass(noise(d), 3000) * env_exp(d, 0.006)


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
              lock=lock, fall=fall, ding=ding, swell=swell, line=line, roll=roll, pop=pop, thunk=thunk, chord=chord, deny=deny, tick=tick)
TRIM = dict(whoosh=0.32, rush=0.5, key=0.8, tick=0.5)  # transitions sit under the hero moments
PAN = dict(key=0.12, glass=0.35, line=0.2, pluck=0.25)


def place(buf, x, t, gain, pan):
    k = int(round(t * SR))
    if k >= buf.shape[1]:
        return
    x = x[: buf.shape[1] - k] * gain
    l, r = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
    buf[0, k:k + len(x)] += x * l * 1.414
    buf[1, k:k + len(x)] += x * r * 1.414


BEAT = 60.0 / TL["bpm"]
BAR = 4 * BEAT
CHORDS = [  # Am, F, C, G  (i VI III VII), one per bar
    [110.0, 164.81, 220.0, 261.63, 329.63],
    [87.31, 174.61, 220.0, 261.63, 349.23],
    [130.81, 196.0, 261.63, 329.63, 392.0],
    [98.0, 196.0, 246.94, 293.66, 392.0],
]
BASS = [55.0, 43.65, 65.41, 49.0]


def gain_curve(points):
    xs, ys = zip(*points)
    return np.interp(np.arange(N) / SR, xs, ys)


def music():
    """Original 120 BPM track in A minor. Sections follow the scene cuts (bar = 2 s)."""
    out = np.zeros((2, N))
    tt = np.arange(N) / SR
    at = TL["at"]
    end_break = at["wipePaper"]            # 55.5: the logo hit
    kick_on, kick_off = 9.0, 52.0
    # --- pad: one chord per bar, 3 harmonics, slow attack, long release
    padg = gain_curve([(0, 0.0), (1.0, 0.6), (4, 0.8), (21, 1.0), (52, 0.9), (55.5, 0.7), (58.5, 0.6), (60, 0.0)])
    for b in range(int(DUR / BAR) + 1):
        t0 = b * BAR
        ch = CHORDS[b % 4]
        d = BAR + 0.7
        n = int(SR * d)
        t = np.arange(n) / SR
        env = np.clip(t / 0.35, 0, 1) * np.where(t > BAR - 0.1, np.exp(-(t - BAR + 0.1) / 0.25), 1.0)
        for j, f in enumerate(ch):
            for side, det in ((0, 0.997), (1, 1.003)):
                x = (np.sin(2 * np.pi * f * det * t) + 0.35 * np.sin(2 * np.pi * 2 * f * det * t + 1.0) + 0.12 * np.sin(2 * np.pi * 3 * f * det * t)) * env
                k = int(t0 * SR)
                if k >= N: continue
                x = x[: N - k]
                out[side, k:k + len(x)] += 0.045 * x * padg[k:k + len(x)]
    # --- pulse tick in the intro (re-reads, every beat), fading out as the kick arrives
    for i in range(int(kick_on / BEAT)):
        t0 = i * BEAT
        lv = 0.5 * min(1, t0 / 3.0) * (1 if t0 < 8 else 0)
        if lv <= 0: continue
        x = sine(1500, 0.05) * env_exp(0.05, 0.008, 0.001) * lv * 0.5
        k = int(t0 * SR); out[0, k:k + len(x)] += x; out[1, k:k + len(x)] += x
    # --- bass: eighth notes, A minor roots, from 4 s until the break
    bassg = gain_curve([(0, 0), (4, 0.0), (4.5, 0.7), (21, 1.0), (52, 1.0), (52.1, 0.0), (55.5, 0.0), (55.6, 0.9), (58, 0.6), (60, 0)])
    for i in range(int(DUR / (BEAT / 2))):
        t0 = i * BEAT / 2
        if t0 < 4 or (52 <= t0 < 55.5): continue
        root = BASS[int(t0 // BAR) % 4]
        oct_up = (i % 4 == 3)
        f = root * (2 if oct_up else 1)
        d = 0.34
        x = (sine(f, d) + 0.5 * sine(2 * f, d) + 0.2 * sine(3 * f, d)) * env_exp(d, 0.16, 0.004)
        k = int(t0 * SR); g = bassg[min(N - 1, k)] * (0.55 if oct_up else 0.8)
        x = x[: N - k]
        out[0, k:k + len(x)] += 0.14 * g * x; out[1, k:k + len(x)] += 0.14 * g * x
    # --- arpeggio: 16th notes over the chord, opens up with the story
    arpg = gain_curve([(0, 0), (4, 0.0), (6, 0.5), (21, 0.9), (40, 1.0), (52, 0.7), (55.5, 0.0), (55.8, 0.7), (60, 0.0)])
    pat = [0, 2, 3, 4, 3, 2, 1, 2]
    for i in range(int(DUR / (BEAT / 4))):
        t0 = i * BEAT / 4
        if t0 < 4 or (55.2 <= t0 < 55.5): continue
        ch = CHORDS[int(t0 // BAR) % 4]
        f = ch[pat[i % 8]] * (2 if (i // 8) % 2 else 1)
        d = 0.32
        x = (sine(f, d) + 0.3 * sine(2 * f, d) + 0.08 * sine(3 * f, d)) * env_exp(d, 0.09, 0.002)
        k = int(t0 * SR); g = arpg[min(N - 1, k)]
        pan = 0.6 * np.sin(i * 0.9)
        l, r = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
        x = x[: N - k]
        out[0, k:k + len(x)] += 0.035 * g * x * l * 1.414; out[1, k:k + len(x)] += 0.035 * g * x * r * 1.414
    # --- drums
    def hit(sig, t0, g):
        k = int(t0 * SR)
        if k >= N: return
        sig = sig[: N - k]
        out[0, k:k + len(sig)] += g * sig; out[1, k:k + len(sig)] += g * sig
    kicks = []
    t0 = kick_on
    while t0 < kick_off - 1e-6:
        kicks.append(t0); t0 += BEAT
    t0 = end_break
    while t0 < 57.5:                      # one bar of kicks under the logo build
        kicks.append(t0); t0 += BEAT
    for kt in kicks:
        d = 0.3
        tk = t_(d)
        sig = sine(45 + 90 * np.exp(-tk / 0.035), d) * env_exp(d, 0.11, 0.001)
        click = highpass(noise(0.012), 2000) * env_exp(0.012, 0.003) * 0.25
        sig[: len(click)] += click
        hit(sig, kt, 0.5)
    for i in range(int(DUR / (BEAT / 2))):
        t0 = i * BEAT / 2
        if t0 < 14 or t0 >= 52: continue
        off = (i % 2 == 1)
        d = 0.09 if off else 0.045
        sig = highpass(highpass(noise(d), 6000), 6000) * env_exp(d, 0.03 if off else 0.012, 0.001)
        hit(sig, t0, 0.07 if off else 0.035)
    for i in range(int(DUR / BEAT)):
        t0 = i * BEAT
        if t0 < 21 or t0 >= 52 or (i % 4) not in (1, 3): continue
        d = 0.22
        sig = highpass(noise(d), 1500) * env_exp(d, 0.05, 0.002) + 0.3 * sine(190, d) * env_exp(d, 0.04)
        hit(sig, t0, 0.16)
    # --- riser into the logo
    rs, re_ = 52.0, end_break
    d = re_ - rs
    tr = t_(d)
    ramp = (tr / d) ** 2.2
    sw = sine(np.linspace(180, 2400, int(SR * d)), d) * 0.08 + highpass(noise(d), 2500) * 0.12
    hit(sw * ramp, rs, 0.55)
    # --- sidechain: duck pad, bass and arp against the kicks
    duck = np.ones(N)
    for kt in kicks:
        k = int(kt * SR); n = int(0.35 * SR)
        if k >= N: continue
        env = 1 - 0.55 * np.exp(-np.arange(min(n, N - k)) / (SR * 0.11))
        duck[k:k + len(env)] = np.minimum(duck[k:k + len(env)], env)
    return out, duck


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
    sfx = np.zeros((2, N))
    for c in TL["cues"]:
        v = VOICES[c["s"]](c["p"])
        pan = PAN.get(c["s"], 0.0) * float(rng.uniform(-1, 1))
        place(sfx, v, c["t"], c["g"] * TRIM.get(c["s"], 1.0), pan)
    mus, duck = music()
    sfx_peak = np.max(np.abs(sfx))
    sfx *= 0.85 / sfx_peak
    MUSIC_GAIN = 0.5
    buf = np.zeros((2, N))
    for ch in range(2):
        buf[ch] = sfx[ch] + MUSIC_GAIN * mus[ch] * (0.55 + 0.45 * duck)
        buf[ch] = reverb(buf[ch], 1.1, 0.12)
    buf = np.tanh(buf * 1.15) / np.tanh(1.15)
    buf *= 0.89 / np.max(np.abs(buf))
    fade = int(1.2 * SR)
    buf[:, -fade:] *= np.linspace(1, 0, fade) ** 1.5
    pcm = (buf.T * 32767).astype("<i2")
    with wave.open(dst, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    # stems for metering
    np.save(str(HERE / "build" / "mus.npy"), mus.astype("float32"))
    np.save(str(HERE / "build" / "sfx.npy"), sfx.astype("float32"))
    print("wrote", dst, f"{N / SR:.3f}s")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else str(HERE / "build" / "sfx.wav"))
