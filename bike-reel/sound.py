"""The sound of the reel. The music is made here with numpy, so there is nothing to license: a riser
into the cut, a low hit, a slow dark beat and wind. finish.py mixes it with the sound of the clip.

    python sound.py music.wav [cut in seconds] [length in seconds]        only the music
"""
import argparse
import subprocess
import wave

import numpy as np

SR = 48000
RNG = np.random.default_rng(4)
BEAT = 10 / 24                              # 144 beats a minute: three bars of eight fill the ten seconds after the cut
LOUDNESS, PEAK = -14.0, -3.0                # LUFS, and dB for the highest peak (encoding can add up to 1 dB, most at the hit)
BELOW = 8.0                                 # dB between the music and the clip's own sound
MOST = 30.0                                 # highest gain, so that a nearly silent clip is not blown up to noise


# --------------------------------------------------------------------------------- instruments
def t_(d):
    return np.arange(int(d * SR)) / SR


def noise(d):
    return RNG.normal(size=int(d * SR))


def band(x, lo, hi):
    """Smooth band-pass in the frequency domain."""
    f = np.fft.rfftfreq(len(x), 1 / SR)
    g = 1 / (1 + (lo / np.maximum(f, 1e-3)) ** 6) / (1 + (f / hi) ** 6)
    return np.fft.irfft(np.fft.rfft(x) * np.sqrt(g), len(x))


def tone(freq):
    """Sine wave for a changing frequency."""
    return np.sin(2 * np.pi * np.cumsum(freq) / SR)


def kick():
    t = t_(0.42)
    body = tone(46 + 120 * np.exp(-t / 0.022) + 38 * np.exp(-t / 0.09)) * np.exp(-t / 0.13)
    return np.tanh(1.7 * body) + 0.25 * band(noise(0.42), 1500, 8000) * np.exp(-t / 0.004)


def bass(f, d):
    """Long low note; the uneven overdrive adds the overtones that a phone speaker can play."""
    t = t_(d)
    x = tone(f * (1 + 0.9 * np.exp(-t / 0.018))) * np.clip(t / 0.004, 0, 1) * np.exp(-t / (d * 0.55)) * np.clip((d - t) / 0.03, 0, 1)
    return band(np.tanh(2.6 * x + 0.5), 30, 9000) * 0.8


def hit():
    """The blow at the cut: a deep note on the key of the music and a burst of air that phones can play."""
    t = t_(2.6)
    low = np.tanh(2.0 * tone(46.25 + 80 * np.exp(-t / 0.05)) * np.exp(-t / 0.6))
    air = band(noise(2.6), 250, 7000) * (np.exp(-t / 0.06) + 0.35 * np.exp(-t / 0.45))
    return 0.75 * low + 1.1 * air


def clap():
    t = t_(0.5)
    e = sum(np.where(t > o, np.exp(-(t - o) / 0.007), 0) for o in (0, .011, .021)) * 0.6 + np.where(t > .03, np.exp(-(t - .03) / 0.085), 0)
    return band(noise(0.5), 900, 6500) * e * 1.6


def hat(d=0.045):
    return band(noise(0.2), 7500, 16000) * np.exp(-t_(0.2) / d) * 1.1


def bell(f):
    t = t_(1.6)
    ring = np.sin(2 * np.pi * f * 2.01 * t) * np.exp(-t / 0.25) * 1.3
    start = np.clip(t / 0.003, 0, 1)
    return start * (np.sin(2 * np.pi * f * t + ring) * np.exp(-t / 0.42) + 0.35 * np.sin(4 * np.pi * f * t) * np.exp(-t / 0.2))


def reverb(x, d, wet):
    """Returns left and right with a room made of fading noise."""
    out = []
    for _ in range(2):
        room = band(noise(d), 250, 5200) * np.exp(-t_(d) / (d * 0.22))
        room /= np.sqrt((room ** 2).sum())
        n = len(x) + len(room)
        out.append(x + wet * np.fft.irfft(np.fft.rfft(x, n) * np.fft.rfft(room, n), n)[:len(x)])
    return np.stack(out, 1)


# --------------------------------------------------------------------------------------- music
def put(buf, x, at, gain=1.0):
    i = max(0, round(at * SR))
    x = x[:max(0, len(buf) - i)]
    buf[i:i + len(x)] += x * gain


# one entry per bar: low note in Hz, melody as (beat, half tones above the F sharp of 185 Hz)
BARS = [(46.25, [(0, 12), (1.5, 15), (3, 19), (4.5, 14), (6, 12), (7, 10)]),
        (36.71, [(0, 12), (1.5, 15), (3, 20), (4.5, 19), (6, 15), (7, 12)]),
        (41.20, [(0, 14), (1.5, 17), (3, 22), (4.5, 19), (6, 17), (7, 14)])]


def music(cut, length):
    n = round(length * SR)
    low, bells, drums, wind, duck = np.zeros(n), np.zeros(n), np.zeros(n), band(RNG.normal(size=n), 180, 900), np.ones(n)
    now = np.arange(n) / SR
    # before the cut: a quiet hum, four ticks that count in, a riser, a breath of silence; then the hit
    for k in range(1, 5):
        put(drums, hat(0.02), cut - k * BEAT, 0.55)
    t = t_(cut)
    u = t / cut
    hum = sum(np.sin(2 * np.pi * f * t) for f in (92.5, 138.6, 185, 277.2)) * np.clip(t / 0.05, 0, 1) * (1 + 0.3 * np.sin(2 * np.pi * t / BEAT))
    sweep = noise(cut)
    rise = (band(sweep, 300, 1800) * (1 - u) * 0.5 + band(sweep, 2500, 12000) * u ** 2) * u ** 2.2 + 0.10 * tone(140 * 2 ** (u * 2.3)) * u ** 2
    put(low, (0.05 * hum + 0.24 * rise) * np.clip((cut - t) / 0.055, 0, 1), 0)
    put(drums, hit(), cut)
    # the beat; on its first stroke the hit stands in for drum and bass
    for b in range(int((length - cut) / BEAT) + 1):
        at, bar, q = cut + b * BEAT, b // 8, b % 8
        root, melody = BARS[bar % len(BARS)]
        if b and (q in (0, 5) or (q == 3 and bar % 2)):
            put(drums, kick(), at, 0.85)
            i = round(at * SR)                                    # everything else makes room for the kick
            duck[i:i + SR // 5] = np.linspace(0.35, 1, SR // 5)[:len(duck[i:i + SR // 5])]
        if b and q in (0, 5):
            put(low, bass(root, BEAT * (4.2 if q == 0 else 2.6)), at, 0.50)
        if q == 4:
            put(drums, clap(), at, 0.42)
        for h in range(2):
            put(drums, hat(), at + h * BEAT / 2, 0.15 if h else 0.24)
        if q == 7:
            for h in range(6):
                put(drums, hat(0.02), at + h * BEAT / 6, 0.10 + 0.02 * h)
        for beat, up in melody:
            if int(beat) == q:
                put(bells, bell(185 * 2 ** (up / 12)), at + (beat - q) * BEAT, 0.16)
    gusts = np.interp(now, np.linspace(0, length, 14), RNG.uniform(0.35, 1.0, 14)) * np.clip((now - cut) / 0.15, 0, 1) * 0.16
    wind = np.stack([wind, np.roll(wind, 900)], 1) * gusts[:, None]
    x = (low[:, None] + reverb(bells, 2.8, 0.55) + wind) * duck[:, None] + reverb(drums, 1.0, 0.07)
    return np.tanh(x * 0.92 / np.percentile(np.abs(x), 99.7))     # a little tape-like saturation


def clicks(cut, n):
    """Two soft mouse clicks before the cut, for the version without music."""
    x = np.zeros(n)
    for at in (cut - 1.45, cut - 0.12):
        for dt, g in ((0, 0.05), (0.075, 0.03)):                  # button down, button up
            put(x, band(noise(0.02), 1800, 7000) * np.exp(-t_(0.02) / 0.0025), at + dt, g)
    return x[:, None]


# ------------------------------------------------------------------------------- mix and loudness
def loudness(x):
    """Loudness of the whole piece in LUFS, as defined in ITU-R BS.1770."""
    z = np.exp(-2j * np.pi * np.fft.rfftfreq(len(x)))             # the two filters of the norm for 48 kHz
    k = (1.53512485958697 - 2.69169618940638 * z + 1.19839281085285 * z ** 2) / (1 - 1.69065929318241 * z + 0.73248077421585 * z ** 2)
    k *= (1 - z) ** 2 / (1 - 1.99004745483398 * z + 0.99007225036621 * z ** 2)
    y = np.fft.irfft(np.fft.rfft(x, axis=0) * k[:, None], len(x), axis=0)
    total = np.concatenate([[0], np.cumsum((y ** 2).sum(1))])
    i = np.arange(0, len(x) - int(0.4 * SR) + 1, SR // 10)        # blocks of 0.4 s, one every 0.1 s
    p = (total[i + int(0.4 * SR)] - total[i]) / (0.4 * SR)
    p = p[p > 10 ** -6.93]                                        # quieter than -70 LUFS does not count,
    if not len(p):
        return -99.0
    p = p[p > p.mean() / 10]                                      # nor what is 10 LU below the rest
    return -0.691 + 10 * np.log10(p.mean())


def limit(x, top):
    """Turns peaks above top down, smoothly and ahead of time. Looks between the samples as well (4 x)."""
    n, w = len(x), SR // 250
    peak = np.abs(np.fft.irfft(np.fft.rfft(x, axis=0), 4 * n, axis=0) * 4).max(1).reshape(n, 4).max(1)
    need = np.pad(np.minimum(1, top / np.maximum(peak, 1e-9)), 2 * w, constant_values=1)
    low = np.lib.stride_tricks.sliding_window_view(need, 2 * w + 1).min(1)
    shape = np.hanning(2 * w + 3)[1:-1]
    return x * np.convolve(low, shape / shape.sum(), 'valid')[:, None]


def level(x, loud, peak):
    """Brings a piece to this loudness, with no peak above peak."""
    gain = 1.0
    for _ in range(10):
        y = limit(x * gain, 10 ** (peak / 20))
        missing = loud - loudness(y)
        if abs(missing) < 0.05:
            break
        gain = min(gain * 10 ** (missing / 20), MOST)
    return y


def from_clip(path, start, n):
    """n samples of the clip's own sound in stereo; silence where it has none."""
    r = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-vn', '-af', f'aresample={SR}:async=1:first_pts=0,atrim=start={start}',
                        '-ac', '2', '-f', 'f32le', '-'], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    y = np.frombuffer(r.stdout, '<f4').reshape(-1, 2)[:n]
    return np.concatenate([y, np.zeros((n - len(y), 2))])


def make(kind, cut, length, clip, start):
    """The finished sound. kind: mix, music or clip; start: where in the clip the part after the cut begins."""
    x = np.zeros((round(length * SR), 2)) if kind == 'clip' else music(cut, length)
    after = x[round(cut * SR):]
    if kind != 'music':
        own = from_clip(clip, start, len(after))
        if loudness(own) < -60:
            print('the clip has no sound of its own')
        else:
            if kind == 'mix':                                     # its peaks stay below those of the music, too
                own = level(own, loudness(after) - BELOW, PEAK - BELOW)
            after += own * np.clip(np.arange(len(own)) / (0.004 * SR), 0, 1)[:, None]
    x = level(x, LOUDNESS, PEAK)
    if kind == 'clip':
        x += clicks(cut, len(x))
    return x * np.clip((length - np.arange(len(x)) / SR) / 0.4, 0, 1)[:, None]


def write(path, x):
    with wave.open(path, 'wb') as f:
        f.setnchannels(2)
        f.setsampwidth(2)
        f.setframerate(SR)
        f.writeframes((np.clip(x, -1, 1) * 32767).round().astype('<i2').tobytes())


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('out')
    ap.add_argument('cut', type=float, nargs='?', default=2, help='when the picture cuts, in seconds (default: 2)')
    ap.add_argument('length', type=float, nargs='?', default=12, help='in seconds (default: 12)')
    a = ap.parse_args()
    write(a.out, make('music', a.cut, a.length, None, 0))
