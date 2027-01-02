"""Calm snowfall and a better exposure for a short clip of a motorcycle in the snow.

    pip install numpy opencv-python-headless onnxruntime        (ffmpeg must be installed too)
    python snow.py --clip in.mp4 --out out.mp4 [--amount 1.0] [--light 1.0] [--seed 7] [--sheet sheet.png]

--amount 0 gives no snow, 1 a calm snowfall; with 2 it gets dense and covers much of the motorcycle in
close views. --light 0 leaves the exposure alone. Size, frame rate, number of frames and sound stay as
they are.

How it works: a depth model says how near every part of the picture is. From that and from points
followed from frame to frame the movement of the camera is worked out. The flakes then fall through
a box of air in front of this moving camera, in metres and seconds, and are drawn through a lens
with its blur and shutter. Whatever is nearer than a flake hides it.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

THREADS = 2
MODEL = os.path.expanduser('~/.cache/bike-reel/depth/depth_small.onnx')
MODEL_URL = ('https://github.com/fabio-sim/Depth-Anything-ONNX/releases/download/v2.0.0/'
             'depth_anything_v2_vits_dynamic.onnx')
MODEL_SUM = '46c4e8eeda3a27f34701831b6a2ec7753d7b38779b215acb5633424703deed8f'

# lens and scene
LENS = 40                         # mm, for the 43.3 mm diagonal of full format
SHUTTER = 1 / 55                  # seconds
MIDDLE = .6                       # metres from the ground to the middle of a motorcycle, where the phone points
BLUR = 2, 5, 8                    # blur in pixels per 1/metre away from the focus, at 1344 pixels height: least, if it cannot be measured, most
FAR = .1                          # 1/metre, where the trees are

# snow
DENSITY = 42                      # flakes per cubic metre
SIZE_MIN, SIZE_MEAN, SIZE_MAX = 3, 8, 22            # mm
SOLID = 2                         # how well a flake shows; 1 would be a full disc of its size
SHINE = 1.15                      # brightness of a flake compared with the snow around it
CLOSE = 2.2                       # times as many flakes while the camera is close, where little air fits into the picture
FRONT = 1.7                       # metres; farther away than this the motorcycle gets fewer flakes in front of it
WIND = .2                         # metres per second

LUM = np.array([.2126, .7152, .0722], np.float32)
_v = np.arange(256) / 255
LINEAR = np.where(_v <= .04045, _v / 12.92, ((_v + .055) / 1.055) ** 2.4).astype(np.float32)
_v = (np.arange(65536) / 65535) ** 2                                        # index: square root of light; ffmpeg counts 256 steps per 8 bit level
DISPLAY = (65280 * np.where(_v <= .0031308, _v * 12.92, 1.055 * _v ** (1 / 2.4) - .055)).astype(np.float32)


def ramp(x, a, b):
    """0 below a, 1 above b, smooth in between."""
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def ease(a, sigma, trust=None, part=None):
    """Smooths along time (first axis). Values with trust 0 are replaced from their neighbours in time,
    values of another part of the clip (after a cut) are only used if the own part has none."""
    a = np.asarray(a, np.float64)
    i = np.arange(len(a))
    w = np.ones(len(a)) if trust is None else np.asarray(trust, np.float64) + 1e-9
    same = 1 if part is None else np.where(part[:, None] == part[None], 1, 1e-5)
    out = None
    for s in (40 * sigma, 4 * sigma, sigma):                                # from wide to narrow, as far as there is enough to go by
        g = np.exp(-.5 * ((i[:, None] - i[None]) / s) ** 2) * w * same
        n = g.sum(1)
        shape = (-1,) + (1,) * (a.ndim - 1)
        v = np.tensordot(g, a, 1) / np.maximum(n, 1e-30).reshape(shape)
        k = ramp(n, .05, .5).reshape(shape)
        out = v if out is None else out + (v - out) * k
    return out


# ---------------------------------------------------------------------------------------- the clip
def probe(path):
    r = subprocess.run(['ffprobe', '-v', 'error', '-show_streams', '-of', 'json', path], stdout=subprocess.PIPE)
    try:
        v = next(s for s in json.loads(r.stdout)['streams'] if s['codec_type'] == 'video')
    except (ValueError, KeyError, StopIteration):
        sys.exit(f'{path} is not a clip that can be read.')
    rate, mean = (int(a) / max(int(b), 1) for a, b in (v[k].split('/') for k in ('r_frame_rate', 'avg_frame_rate')))
    steady = not mean or abs(rate / mean - 1) < .01                         # else the time between pictures varies
    w, h = v['width'], v['height']
    if any(abs(q.get('rotation', 0)) in (90, 270) for q in v.get('side_data_list', [])):    # filmed upright, stored lying
        w, h = h, w
    return {'w': w, 'h': h, 'rate': v['r_frame_rate' if steady else 'avg_frame_rate'], 'fps': rate if steady else mean,
            'matrix': 'auto' if v.get('color_space', 'unknown') != 'unknown' else 'bt709'}


def frames(path, info, w, h):
    """Yields the pictures of the clip at the size w x h."""
    vf = f"scale={w}:{h}:flags={'area' if w < info['w'] else 'bicubic+accurate_rnd+full_chroma_int'}:in_color_matrix={info['matrix']}"
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-threads', str(THREADS), '-i', path, '-an', '-vf', vf, '-fps_mode', 'passthrough',
                          '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], stdout=subprocess.PIPE)
    while len(b := p.stdout.read(w * h * 3)) == w * h * 3:
        yield np.frombuffer(b, np.uint8).reshape(h, w, 3)
    p.stdout.close()
    p.wait()


# ------------------------------------------------------------------------------------------- depth
def get_model(path):
    if not os.path.exists(path):
        print('fetching the depth model (99 MB, only once) ...', flush=True)
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        try:
            urllib.request.urlretrieve(MODEL_URL, path + '.part')
        except OSError as e:
            sys.exit(f'The depth model could not be fetched ({e}). Get {MODEL_URL} by hand and save it as {path}.')
        with open(path + '.part', 'rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != MODEL_SUM:
                sys.exit('The depth model that was fetched is not the expected file. Nothing was done.')
        os.replace(path + '.part', path)
    return path


def flow(a, b, engine=None):
    """For every pixel of a the way to the same point in b."""
    return (engine or cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_FAST)).calc(a, b, None)


def carry(a, way):
    h, w = way.shape[:2]
    y, x = np.mgrid[:h, :w].astype(np.float32)
    return cv2.remap(a, x + way[..., 0], y + way[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def find_cuts(grey):
    """True for every picture that does not follow from the one before it."""
    err = np.zeros(len(grey))
    for i in range(1, len(grey)):
        err[i] = np.abs(carry(grey[i], flow(grey[i - 1], grey[i])).astype(np.float32) - grey[i - 1]).mean()
    near = np.array([np.median(err[max(1, i - 6):i + 7]) for i in range(len(err))])
    return (err > 9) & (err > 2.5 * near)


def nearness(small, grey, cut, path, step):
    """How near every part of every picture is: 0 endless far, about 1 for the nearest things.

    The model looks at every step-th picture; the ones in between take the result of their neighbours along.
    """
    import onnxruntime
    opt = onnxruntime.SessionOptions()
    opt.intra_op_num_threads, opt.inter_op_num_threads = THREADS, 1
    net = onnxruntime.InferenceSession(path, opt, providers=['CPUExecutionProvider'])
    n, (h, w) = len(small), grey[0].shape
    s = 280 / min(w, h)
    size = round(w * s / 14) * 14, round(h * s / 14) * 14
    starts = [0] + list(np.flatnonzero(cut)) + [n]
    keys = sorted({k for a, b in zip(starts, starts[1:]) for k in [*range(a, b, step), b - 1] if a <= k < b})
    found = {}
    for k in keys:
        x = cv2.resize(small[k], size, interpolation=cv2.INTER_AREA).astype(np.float32) / 255
        x = (x - np.float32([.485, .456, .406])) / np.float32([.229, .224, .225])
        d = net.run(None, {net.get_inputs()[0].name: x.transpose(2, 0, 1)[None]})[0].reshape(size[::-1])
        found[k] = np.maximum(d, 0).astype(np.float32)
    # the model's own unit changes a little from picture to picture: the nearest twentieth is set to 1
    unit = np.array([np.percentile(found[k], 95) for k in keys])
    part = np.cumsum(cut)[keys]
    for p in np.unique(part):
        i = part == p
        unit[i] = np.exp(ease(np.log(unit[i]), 2.5))
    found = {k: d / u for (k, d), u in zip(found.items(), unit)}
    out = [None] * n
    here = np.cumsum(cut)
    lo = [cv2.resize(g, size, interpolation=cv2.INTER_AREA) for g in grey]
    for i in range(n):
        if i in found:
            out[i] = found[i].astype(np.float16)
            continue
        a = max(k for k in keys if k < i)
        b = min((k for k in keys if k > i), default=a)
        sides = [(k, 1 / abs(k - i)) for k in {a, b} if here[k] == here[i]]
        total, weight = 0, 1e-6
        for k, share in sides:
            way = flow(lo[i], lo[k])
            miss = cv2.blur(np.abs(carry(lo[k], way).astype(np.float32) - lo[i]), (5, 5))
            g = share * np.exp(-(miss / 12) ** 2) + 1e-4
            total, weight = total + g * carry(found[k], way), weight + g
        out[i] = (total / weight).astype(np.float16)
    return out


def metres(small, near, focal, part, pace):
    """Distance in metres of the nearest things (nearness 1) for every picture, from the snow on the ground.

    Down the picture the nearness of level ground grows in a straight line. Its slope and the row where it
    would reach zero, the horizon, give the distances in heights of the camera and the tilt of the camera.
    The phone points at the middle of the motorcycle, and that gives the height.
    """
    n, (h, w) = len(small), near[0].shape
    k = 4
    y, x = np.mgrid[k // 2:h:k, k // 2:w:k].astype(np.float32)
    f = focal * w / small[0].shape[1]
    low = y > .42 * h
    y, x = (y - h / 2) / f, (x - w / 2) / f
    out, trust = np.ones(n), np.zeros(n)
    for i in range(n):
        d = near[i].astype(np.float32)
        gx, gy = cv2.Sobel(d, cv2.CV_32F, 1, 0, ksize=5) / 128, cv2.Sobel(d, cv2.CV_32F, 0, 1, ksize=5) / 128
        c = LINEAR[cv2.resize(small[i], (w, h), interpolation=cv2.INTER_AREA)[k // 2::k, k // 2::k]]
        hi, lo = c.max(2), c.min(2)
        d, gx, gy = (q[k // 2::k, k // 2::k] for q in (d, gx, gy))
        g = ramp(c @ LUM, .08, .2) * (1 - ramp((hi - lo) / (hi + 1e-4), .5, .75)) * low * (gy > 2e-4) * (np.abs(gx) < 1.2 * np.abs(gy) + 5e-4)
        on = g > .3
        if on.sum() < 60:
            continue
        m, to, g = np.stack([x[on], y[on], np.ones(on.sum())], 1), d[on], g[on]
        share = g
        for _ in range(15):
            r = np.linalg.solve((m * share[:, None]).T @ m + 1e-6 * np.eye(3), (m * share[:, None]).T @ to)
            miss = np.abs(m @ r - to)
            share = g / (1 + (miss / max(1.5 * np.median(miss), .01)) ** 2) ** 2
        if r[1] < .2:
            continue
        tilt = np.clip(r[2] / r[1], -.25, .3)                               # tangent of the tilt, positive: looks down
        slope = r[1] * np.sqrt(1 + tilt ** 2)
        bike = np.percentile(d[d.shape[0] // 4:-d.shape[0] // 4, d.shape[1] // 5:-d.shape[1] // 5], 65)
        height = np.clip(MIDDLE / max(1 - slope * tilt / max(bike, .2), .35), .4, 1.7)
        out[i], trust[i] = np.clip(slope * height, .6, 4), (miss < .05).sum() / d.size
    return np.exp(ease(np.log(out), 8 * pace, trust * (trust > .03), part))


# -------------------------------------------------------------------------------- camera movement
def follow(a, b):
    """Points found in picture a and again in picture b."""
    h, w = a.shape
    eq = cv2.createCLAHE(4, (8, 8))
    a, b = eq.apply(a), eq.apply(b)
    th, tw = h // 7, w // 4
    pts = [c + np.float32([x, y]) for y in range(0, h - th + 1, th) for x in range(0, w - tw + 1, tw)
           if (c := cv2.goodFeaturesToTrack(a[y:y + th, x:x + tw], 14, .02, 6)) is not None]
    if not pts:
        return np.zeros((0, 2), np.float32), np.zeros((0, 2), np.float32)
    p = np.concatenate(pts)
    q, s, _ = cv2.calcOpticalFlowPyrLK(a, b, p, None, winSize=(17, 17), maxLevel=4)
    r, t, _ = cv2.calcOpticalFlowPyrLK(b, a, q, None, winSize=(17, 17), maxLevel=4)
    ok = (s.ravel() > 0) & (t.ravel() > 0) & (np.abs(r - p).reshape(-1, 2).max(1) < .5)
    return p.reshape(-1, 2)[ok], q.reshape(-1, 2)[ok]


def camera(grey, near, nearest, cut, focal, pace):
    """Turning (radians) and shifting (metres) of the scene around the camera from one picture to the next, and
    how many times that far it goes there: 1, or 1.5 to 3 where the clip has lost pictures.

    Far points only show the turning, near points also the shifting, so the two can be told apart.
    """
    h, w = grey[0].shape
    move, good, way, far = np.zeros((len(grey), 6)), np.zeros(len(grey)), np.zeros(len(grey)), np.ones(len(grey))
    for i in range(1, len(grey)):
        if cut[i]:
            continue
        p, q = follow(grey[i - 1], grey[i])
        if len(p) < 60:
            continue
        d = near[i - 1].astype(np.float32)
        d = cv2.remap(d, p[None, :, 0] * d.shape[1] / w, p[None, :, 1] * d.shape[0] / h, cv2.INTER_LINEAR).ravel()
        x, y = (p - (w / 2, h / 2)).T / focal
        o = np.zeros_like(x)
        m = np.concatenate([np.stack([-x * y, 1 + x * x, -y, d, o, -d * x], 1), np.stack([-1 - y * y, x * y, x, o, d, -d * y], 1)])
        to = ((q - p) / focal).T.ravel()
        share = np.ones(len(x))
        hold = np.diag([2e-5, 2e-5, 2e-5, 1e-4, 1e-4, 1e-4]) * len(x)       # small answers where the picture cannot tell
        for _ in range(12):
            g = np.tile(share, 2)[:, None]
            k = np.linalg.solve((m * g).T @ m + hold, (m * g).T @ to)
            miss = np.hypot(*(to - m @ k).reshape(2, -1)) * focal
            share = (1 + (miss / max(1.5 * np.median(miss), .2)) ** 2) ** -2
        move[i], good[i] = k, np.median(miss) < 2 and np.linalg.norm(k[3:]) < .08
        way[i] = np.percentile(np.hypot(*(q - p).T), 75) * 384 / w
    # a single picture that moves further than its neighbours follows after a lost one: the camera did not hurry
    for i in np.flatnonzero(way):
        side = [way[j] for j in range(max(1, i - 4), min(len(way), i + 5)) if j != i and way[j]]
        usual = np.median(side) if len(side) > 3 else 99
        if way[i] > 1.35 * usual + .3:
            good[i] = 0
            if usual > 1:                                                   # slower than that it cannot be told from a small jerk of the hand
                far[i] = np.clip(round(2 * way[i] / usual) / 2, 1, 3)
    if not good.any():
        return move, far
    return np.concatenate([ease(move[:, :3], 1.3 * pace, good), ease(move[:, 3:] * nearest[:, None], 3 * pace, good)], 1), far


def lens_blur(grey, near, focus):
    """How much the lens blurs, taken from the far things in the clip: snowflakes in front of soft trees have to be soft too.

    An edge loses steepness when the picture is blurred a little more, the less the softer it already was.
    The flakes get two thirds of that blur: with all of it hardly any snowfall would be left in the close views.
    """
    def steep(a, s):
        a = cv2.GaussianBlur(a, (0, 0), s)
        return cv2.magnitude(cv2.Sobel(a, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(a, cv2.CV_32F, 0, 1, ksize=3))
    h, w = grey[0].shape
    up, down = 0, 0
    for i in range(0, len(grey), max(1, len(grey) // 60)):
        far = cv2.erode((cv2.resize(near[i].astype(np.float32), (w, h)) < .25).astype(np.uint8), np.ones((17, 17))) > 0
        a = np.sqrt(grey[i].astype(np.float32) / 255)
        one, three = steep(a, 1), steep(a, 3)
        far &= one >= cv2.dilate(one, np.ones((5, 5)))
        if focus[i] < FAR + .2 or far.sum() < 50:                           # focused too far away or too little to see
            continue
        far &= one > max(np.percentile(one[far], 70), .05)
        if not far.any():
            continue
        q = np.clip(one[far] / np.maximum(three[far], 1e-6), 1.02, 2.99) ** 2
        r = 2 * np.median(np.sqrt((9 - q) / (q - 1)))                       # radius of the blur
        r, x = (r + .75 * min(r / 1.25, 1)) * 1344 / h, focus[i] - FAR
        up, down = up + r * x, down + x * x
    return float(np.clip(.65 * up / down, BLUR[0], BLUR[2])) if down else BLUR[1]


# ------------------------------------------------------------------------------------------- light
def measure(small):
    """Colour and brightness of the light in stops, taken from snow and sky, one row per picture."""
    row, share = [], []
    for im in small:
        c = LINEAR[cv2.resize(im, None, fx=.5, fy=.5, interpolation=cv2.INTER_AREA)]
        y, hi, lo = c @ LUM, c.max(2), c.min(2)
        g = ramp(y, .06, .2) * (1 - ramp(y, .8, .95)) * (1 - ramp((hi - lo) / (hi + 1e-4), .45, .7)) + 1e-5
        row.append(np.log2((c * g[..., None]).sum((0, 1)) / g.sum() + 1e-5))
        share.append(g.mean())
    return np.array(row), np.array(share)


def box(a, r):
    return cv2.blur(a, (2 * r + 1, 2 * r + 1), borderType=cv2.BORDER_REFLECT)


def guide(pic, a, r, eps):
    """Smooths a, but keeps its edges where pic has edges. Returns the line a = k * pic + m per pixel."""
    mp, ma = box(pic, r), box(a, r)
    k = (box(pic * a, r) - mp * ma) / (box(pic * pic, r) - mp * mp + eps)
    return box(k, r), box(ma - k * mp, r)


class Light:
    """Lifts the dark half, keeps snow and sky, brings warm and grey parts of the clip a little closer."""

    def __init__(self, small, fps, strength):
        self.strength = strength
        row, share = measure(small)
        slow = ease(row, .6 * fps, share)
        mean = np.average(row, axis=0, weights=share)
        y, tint = slow @ LUM, slow - (slow @ LUM)[:, None]
        self.tint = np.clip(.55 * ((mean - mean @ LUM) - tint), -.14, .14)
        self.level = np.clip(.5 * (mean @ LUM - y), -.15, .15)
        # the darker the dark half of the whole clip, the more it is lifted
        ev = np.log2(np.array([np.percentile(LINEAR[im[::4, ::4]] @ LUM, (15, 40)) for im in small]).mean(1) + 1e-4)
        self.dark = float(np.clip(.57 + .2 * (-5.4 - np.median(ev)), .2, .75))

    def __call__(self, pic, i):
        """8 bit picture -> light, brighter where it was dark."""
        s = self.strength
        if not s:
            return cv2.LUT(pic, LINEAR)
        h, w = pic.shape[:2]
        c = cv2.LUT(pic, (LINEAR[:, None] * 2 ** (s * (self.tint[i] + self.level[i]))).astype(np.float32)[None])
        y = cv2.transform(c, LUM[None])
        ev = cv2.log(y + 8e-4) * np.float32(1 / np.log(2))
        small = cv2.resize(ev, (w // 4, h // 4), interpolation=cv2.INTER_AREA)
        k, m = guide(small, small, max(2, round(w / 55)), .35)
        base = cv2.resize(k, (w, h)) * ev + cv2.resize(m, (w, h))
        # stops to add for every brightness of the surroundings: most in the dark, little in the snow, none near white
        x = np.linspace(-12, 4, 8192)
        up = self.dark * (1 - ramp(x, -6, -1.6)) + .5 * (1 - ramp(x, -1.9, -.1))
        up = 2 ** (s * up * (.2 + .8 * ramp(x, -7.4, -4.3)))                # black stays black
        gain = up.astype(np.float32)[((np.clip(base, -12, 3.99) + 12) * 512).astype(np.uint16)]
        y *= gain
        # soft shoulder instead of hard white
        x = np.linspace(0, 8, 16385)[1:]
        soft = (np.where(x > .7, 1 - .3 * np.exp(-(x - .7) / .3), x) / x).astype(np.float32)
        gain *= (q := soft[(np.minimum(y, 7.9) * 2048).astype(np.uint16)])
        y *= q
        # colour: weak tints in the black parts are noise of the clip
        c = [q * gain for q in cv2.split(c)]
        hi, lo = np.maximum(np.maximum(c[0], c[1]), c[2]), np.minimum(np.minimum(c[0], c[1]), c[2])
        q = 1 / (hi + 1e-5)
        k = 1 - s * .6 * (1 - ramp(base, -6.8, -5)) * (1 - ramp((hi - lo) * q, .45, .8))
        c = cv2.merge([np.maximum(y + (q - y) * k, 0) for q in c])
        # faint glow around lamps and bright sky
        tiny = cv2.resize(c, (w // 8, h // 8), interpolation=cv2.INTER_AREA)
        hot = tiny * ramp(tiny @ LUM, .55, .95)[..., None]
        glow = cv2.GaussianBlur(hot, (0, 0), w / 250) + cv2.GaussianBlur(hot, (0, 0), w / 70)
        return cv2.add(c, cv2.resize(glow * np.float32(.05 * s), (w, h)))


# ------------------------------------------------------------------------------------------ flakes
class Flakes:
    """A box of air in front of the camera, in metres: x to the right, y down, z away from the camera.

    A flake that leaves the box on one side comes back on the other side as a new one, always outside
    the picture or so far away that it is not visible yet.
    """

    def __init__(self, rng, density, z0, z1, view, smallest=SIZE_MIN):
        self.rng, self.z, self.smallest = rng, (z0, z1), smallest
        self.half = np.float32([view[0] * z1 + .5, view[1] * z1 + .6])
        density *= np.exp(-(smallest - SIZE_MIN) / (SIZE_MEAN - SIZE_MIN))
        n = int(density * 4 * self.half.prod() * (z1 - z0))
        self.p = (rng.random((n, 3)) * np.array([2, 2, z1 - z0]) + [-1, -1, z0]).astype(np.float32)
        self.p[:, :2] *= self.half
        self.size, self.fall, self.shine, self.swing, self.turn, self.phase, self.rank, self.turnout = np.empty((8, n), np.float32)
        self.lump = np.empty((n, 4, 3), np.float32)
        self.renew(np.ones(n, bool))
        # slow swirls of the air, a few metres wide: direction of the wave, direction of the push, rhythm
        a = rng.uniform(0, 2 * np.pi, 6)
        self.wave = np.stack([np.cos(a), .6 * np.sin(2 * a + 1), np.sin(a)], 1) * rng.uniform(1, 3.5, 6)[:, None]
        push = np.cross(self.wave, rng.normal(size=(6, 3)))
        self.push = push / np.linalg.norm(push, axis=1, keepdims=True) * rng.uniform(.07, .14, 6)[:, None]
        self.beat = np.stack([rng.uniform(.4, 1.5, 6), rng.uniform(0, 2 * np.pi, 6)], 1)
        self.at = np.zeros(3)

    def renew(self, i):
        n, rng = int(i.sum()), self.rng
        mean, low = SIZE_MEAN - SIZE_MIN, self.smallest
        d = low - mean * np.log(1 - rng.random(n) * (1 - np.exp(-(SIZE_MAX - low) / mean)))      # many small, few big
        self.size[i] = d / 1000
        self.fall[i] = .62 * d ** .16 * rng.normal(1, .14, n).clip(.6, 1.4)                      # big ones fall a little faster
        self.shine[i] = rng.uniform(.75, 1.1, n)
        self.turn[i] = 2 * np.pi * rng.uniform(.3, 1.2, n) * rng.choice([-1, 1], n)
        self.swing[i] = rng.uniform(.04, .3, n)
        self.phase[i] = rng.uniform(0, 2 * np.pi, n)
        self.rank[i], self.turnout[i] = rng.random((2, n))
        # a big flake is a loose lump, one body and three smaller ones around it: place and size of each
        a, far, big = rng.uniform(0, 2 * np.pi, (n, 4)), rng.uniform(.2, .5, (n, 4)), rng.uniform(.4, .65, (n, 4))
        far[:, 0], big[:, 0] = 0, rng.uniform(.8, .95, n)
        self.lump[i] = np.stack([far * np.cos(a), far * np.sin(a), big], 2)

    def speed(self, t, wind, down):
        """Metres per second of every flake in the air."""
        a = self.turn * np.float32(t) + self.phase
        v = (self.fall * (1 + np.float32(.12) * np.sin(np.float32(1.7) * a)))[:, None] * np.float32(down) + np.float32(wind)
        v[:, 0] += self.swing * np.cos(a)
        v[:, 2] += self.swing * np.sin(a)
        rest = self.wave @ self.at + self.beat[:, 0] * t + self.beat[:, 1]
        return v + np.sin(self.p @ np.float32(self.wave.T) + np.float32(rest % (2 * np.pi))) @ np.float32(self.push)

    def step(self, t, dt, wind, down, move, far):
        """Moves on to the next picture. Returns the place of every flake before that and its speed seen from the camera.
        Where the clip has lost pictures the camera goes far times its usual way, the flakes fall on as usual."""
        (a, b, c), shift = move[:3] / dt, move[3:] / dt
        turn = np.float32([[0, c, -b], [-c, 0, a], [b, -a, 0]])             # p @ turn is the cross product with p
        now, v, pan = self.p, self.speed(t, wind, down), self.p @ turn + np.float32(shift)
        self.p = now + (v + pan * np.float32(far)) * np.float32(dt)
        self.at -= shift * dt * far
        rng, (z0, z1) = self.rng, self.z
        for axis in (0, 1):
            b, c = self.half[axis], self.half[1 - axis]
            out = np.abs(self.p[:, axis]) > b
            self.p[out, axis] -= np.sign(self.p[out, axis]) * 2 * b
            self.p[out, 1 - axis] = rng.uniform(-c, c, out.sum())
            self.renew(out)
        out = (self.p[:, 2] < z0) | (self.p[:, 2] > z1)
        self.p[out, 2] += np.where(self.p[out, 2] < z0, z1 - z0, z0 - z1)
        self.p[out, :2] = rng.uniform(-1, 1, (out.sum(), 2)) * self.half
        self.renew(out)
        return now, v + pan

    def seen(self, t, now, v, focal, w, h, focus, lens, fade, there):
        """The flakes in the picture, one row each: middle x y, way x y while the shutter is open, half
        width, strength, nearness for what hides them, brightness, share of a flat disc."""
        z = now[:, 2]
        ok = (np.abs(now[:, 0]) * focal < (w / 2 + .15 * h) * z) & (np.abs(now[:, 1]) * focal < .65 * h * z)
        now, v, z, size, shine = now[ok], v[ok], z[ok], self.size[ok], self.shine[ok]
        end = now + v * SHUTTER
        a = now[:, :2] / z[:, None] * focal
        way = end[:, :2] / np.maximum(end[:, 2], .05)[:, None] * focal - a
        mid = a + way / 2 + (w / 2, h / 2)
        r = size * focal / z / 2
        blur = lens * np.abs(1 / z - focus) * h / 1344
        a0, a1, b0, b1 = fade
        solid = SOLID / (1 + (r / 7 * 1344 / h) ** 2) ** .65                # close to the lens a flake is a loose, translucent thing
        mass = solid * np.pi * r * r * ramp(z, a0, a1) * (1 - ramp(z, b0, b1))
        mass *= np.clip((1.2 * there - self.turnout[ok]) / .2, 0, 1)        # only this share of the flakes is there, the others fade in
        # only some of the flakes this side of the motorcycle cross it, the others pass behind it as if farther away
        back = np.clip((self.rank[ok] - min(1.1, FRONT * focus)) / .15 + .5, 0, 1)
        hide = np.minimum(1 / z, .75 * focus) * back + (1 - back) / z

        def rows(i, mid, r, mass):
            least = 1.6 * h / 1344
            flat = blur[i] ** 2 / (blur[i] ** 2 + r * r + 4 * least ** 2)    # far out of focus a flake is an even disc
            soft = (1.22 - .17 * flat) * np.sqrt(r * r + blur[i] ** 2 + least ** 2)
            long = np.maximum(np.hypot(*way[i].T), .3 * soft)
            return np.column_stack([mid, way[i], soft, mass / (long * soft * 1.178), hide[i], shine[i], flat])
        lumpy = (r > 2.2) & (blur < 1.5 * r)                                # only where its shape can be seen
        i = np.flatnonzero(~lumpy)
        out = [rows(i, mid[i], r[i], mass[i])]
        i = np.flatnonzero(lumpy)
        turn = (self.turn[ok] * t * .6 + self.phase[ok])[i]
        c, s = np.cos(turn), np.sin(turn)
        part = self.lump[ok][i]
        for k in range(4):
            x, y, q = part[:, k].T
            share = q ** 2 / (part[:, :, 2] ** 2).sum(1)
            out.append(rows(i, mid[i] + (np.stack([c * x - s * y, s * x + c * y], 1) * r[i, None]), q * r[i], share * mass[i]))
        return np.concatenate(out).astype(np.float32)


def draw(f, near, w, h):
    """Draws the flakes. near: 1/metres of the picture. Returns what they cover and how much light they add."""
    size = w * h
    near = near.ravel()
    x0, y0, wx, wy, soft, strong, close, shine, flat = f.T
    long = np.hypot(wx, wy)
    ux, uy = np.where(long > 1e-3, wx / np.maximum(long, 1e-3), 0), np.where(long > 1e-3, wy / np.maximum(long, 1e-3), 1)
    long = np.maximum(long, .3 * soft)
    tail = soft + .35 * long                                                # the streak fades out softly at both ends
    steps = np.array([2, 3, 4, 5, 6, 8, 10, 13, 17, 22, 28, 36, 46, 60, 80, 105, 140, 190, 260, 400])
    cx = np.searchsorted(steps, np.minimum(np.abs(ux) * (long / 2 + tail) + np.abs(uy) * soft, 400))
    cy = np.searchsorted(steps, np.minimum(np.abs(uy) * (long / 2 + tail) + np.abs(ux) * soft, 400))
    ix, iy = np.round(x0).astype(np.int64), np.round(y0).astype(np.int64)
    place, dark, lit = [], [], []
    for g in np.unique(cx * 100 + cy):
        sel = np.flatnonzero(cx * 100 + cy == g)
        rx, ry = steps[g // 100], steps[g % 100]
        ox, oy = np.arange(-rx, rx + 1), np.arange(-ry, ry + 1)
        for s in np.array_split(sel, max(1, len(sel) * ox.size * oy.size // 300_000)):
            c, d, r, l, e, even = (q[s, None, None].astype(np.float32) for q in (ux, uy, soft, long, tail, flat))
            dx, dy = (ox - (x0 - ix)[s, None, None]).astype(np.float32), (oy[:, None] - (y0 - iy)[s, None, None]).astype(np.float32)
            along, across = dx * c + dy * d, dy * (c / r) - dx * (d / r)
            # a round spot drawn out along its way: (1 - x^2 - y^2)^2 summed up over x, or 1 for the flat disc
            c = np.maximum(1 - across * across, 0)
            q, half, along = np.sqrt(c), l / 2 / e, along / e
            a = 0
            for x, sign in ((np.clip(along + half, -q, q), 1), (np.clip(along - half, -q, q), -1)):
                d = x * x
                a = a + sign * x * (1.125 * (1 - even) * (c * c + d * (d / 5 - c * (2 / 3))) + .375 * even)
            k, y, x = np.nonzero(a > 1e-3)
            a, k = a[k, y, x], s[k]
            x, y = ix[k] + ox[x], iy[k] + oy[y]
            use = (x >= 0) & (x < w) & (y >= 0) & (y < h)
            a, k, at = a[use], k[use], (y * w + x)[use]
            q = close[k]
            a *= strong[k] * np.clip((q - near[at]) / (.14 * q) + .5, 0, 1)        # hidden by whatever is nearer
            a = -np.log1p(-np.minimum(a, .85))                              # adds up where flakes overlap
            for q, r in ((place, at), (dark, a), (lit, a * shine[k])):
                q.append(r)
    if not place:
        return np.zeros((h, w), np.float32), np.zeros((h, w), np.float32)
    place = np.concatenate(place)
    dark, lit = (np.bincount(place, np.concatenate(q), size).astype(np.float32).reshape(h, w) for q in (dark, lit))
    cover = -np.expm1(-dark)
    return cover, lit * cover / np.maximum(dark, 1e-9)


def sky_light(c):
    """Light that reaches the flakes, small: the snow and sky around, warm near the sun."""
    small = cv2.resize(c, (48, round(48 * c.shape[0] / c.shape[1])), interpolation=cv2.INTER_AREA)
    y = small @ LUM
    g = (ramp(y, .03, .25) + 1e-3)[..., None]
    near = cv2.GaussianBlur(small * g, (0, 0), 7) / cv2.GaussianBlur(np.repeat(g, 3, 2), (0, 0), 7)
    sun = ramp(y, .35, .7) * ramp(small[..., 0] - small[..., 2], .08, .35)  # flakes in front of a low sun glow in its colour
    near = near + 1.2 * cv2.GaussianBlur(small * sun[..., None], (0, 0), 5)
    g = (ramp(y, .05, .3) * (1 - ramp(y, .7, .95)) + 1e-4)[..., None]
    return near, (small * g).sum((0, 1)), float(g.sum())


# --------------------------------------------------------------------------------------- the whole
class Scene:
    """Everything that is known about the clip before the first picture is made."""

    def __init__(self, path, model, amount, light, seed):
        self.info = info = probe(path)
        self.path, self.amount = path, amount
        w, h = info['w'], info['h']
        t = time.time()

        def say(what):
            nonlocal t
            print(f'  {what:<22}{time.time() - t:6.1f} s', flush=True)
            t = time.time()
        k = 384 / min(w, h)
        small = list(frames(path, info, round(w * k / 2) * 2, round(h * k / 2) * 2))
        self.n = len(small)
        grey = [cv2.cvtColor(s, cv2.COLOR_RGB2GRAY) for s in small]
        half = [cv2.resize(g, None, fx=.5, fy=.5, interpolation=cv2.INTER_AREA) for g in grey]
        self.cut = find_cuts(half)
        say('reading')
        self.light = Light(small, info['fps'], light)
        say('light')
        self.focal = .5 * np.hypot(w, h) / (43.27 / 2 / LENS)
        if not amount:
            return
        part, pace = np.cumsum(self.cut), info['fps'] / 24                  # lengths of time below are in 24ths of a second
        self.near = nearness(small, grey, self.cut, get_model(model), max(1, round(3 * pace)))
        say('depth')
        focal = self.focal * grey[0].shape[1] / w
        self.nearest = metres(small, self.near, focal, part, pace)
        say('distances')
        self.move, self.far = camera(grey, self.near, self.nearest, self.cut, focal, pace)
        say('camera movement')
        # the camera is sharp on the motorcycle: the nearer things in the middle of the picture
        mid = [np.percentile(d[d.shape[0] // 4:-d.shape[0] // 4, d.shape[1] // 5:-d.shape[1] // 5].astype(np.float32), 65) for d in self.near]
        self.focus = ease(mid, 5 * pace) / self.nearest
        self.lens = lens_blur(grey, self.near, self.focus)
        # light for the flakes, from the finished pictures
        tiny = [cv2.resize(s, None, fx=.5, fy=.5, interpolation=cv2.INTER_AREA) for s in small]
        found = [sky_light(self.light(s, i)) for i, s in enumerate(tiny)]
        near, whole, share = (np.array([p[j] for p in found]) for j in range(3))
        whole = ease(whole / share[:, None], 8 * pace, share / share.max())
        self.env = ease(.5 * near + .5 * whole[:, None, None], 2.5 * pace).astype(np.float32)
        say('light for the flakes')
        self.fall(seed)
        say('snowfall')

    def fall(self, seed):
        """Lets the snow fall through the whole clip and keeps what is in each picture."""
        w, h, dt = self.info['w'], self.info['h'], 1 / self.info['fps']
        rng = np.random.default_rng(seed)
        view = w / 2 / self.focal, h / 2 / self.focal
        many, close = DENSITY * self.amount, ramp(self.focus, .3, .8)
        air = [(Flakes(rng, many, .18, 14, view), (.18, .32, 11, 14), np.ones(self.n)),
               (Flakes(rng, many * .3, 11, 26, view, 6), (11, 14, 20, 26), np.ones(self.n)),
               (Flakes(rng, many * (CLOSE - 1), .18, 6, view), (.18, .32, 4, 6), close)]
        down = np.array([0, .993, .12])                                     # the phone looks slightly down
        yaw, side = 0, rng.choice([-1, 1])
        self.flakes = []
        for i in range(self.n):
            t, to = i * dt, min(i + 1, self.n - 1)
            blow = WIND * (1 + .35 * np.sin(1.1 * t + 1) + .2 * np.sin(2.3 * t))
            wind = blow * side * np.array([np.cos(yaw), 0, -np.sin(yaw)])
            out = []
            for a, fade, there in air:
                now, v = a.step(t, dt, wind, down, self.move[to], self.far[to])
                out.append(a.seen(t, now, v, self.focal, w, h, self.focus[i], self.lens, fade, there[i]))
            yaw += self.move[to, 1] * self.far[to]
            f = np.concatenate(out)
            # leave out what stands behind something: the farthest thing around the flake is nearer than the flake
            d = cv2.erode(self.near[i].astype(np.float32), np.ones((5, 5))) / self.nearest[i]
            x = np.clip(f[:, 0] * d.shape[1] / w, 0, d.shape[1] - 1).astype(int)
            y = np.clip(f[:, 1] * d.shape[0] / h, 0, d.shape[0] - 1).astype(int)
            long = np.maximum(np.hypot(f[:, 2], f[:, 3]), .3 * f[:, 4])
            q = np.minimum(long / 2 / (f[:, 4] + .35 * long), 1)
            peak = f[:, 5] * q * (2.25 - 1.5 * q ** 2 + .45 * q ** 4)
            f[:, 5] *= ramp(peak, .01, .03)                                 # the faintest fade away
            self.flakes.append(f[(peak > .012) & ((f[:, 6] > .8 * d[y, x]) | (f[:, 4] > 6))])

    def picture(self, pic, i):
        """Finished picture i as light."""
        c = self.light(pic, i)
        if not self.amount:
            return c
        h, w = c.shape[:2]
        # the edges of the depth follow the edges of the picture
        half = w // 2, h // 2
        grey = cv2.resize(cv2.cvtColor(pic, cv2.COLOR_RGB2GRAY), half, interpolation=cv2.INTER_AREA).astype(np.float32) / 255
        d = cv2.resize(self.near[i].astype(np.float32), half)
        k, m = guide(grey, d, max(2, round(w / 190)), 2e-3)
        d = cv2.resize(k * grey + m, (w, h)) / self.nearest[i]
        cover, lit = draw(self.flakes[i], d, w, h)
        # as bright as snow under the open sky; in front of something brighter it is only a little darker than that
        light = np.minimum(cv2.resize(self.env[i], (w, h)) * np.float32(SHINE), .85)
        at = np.flatnonzero(cover.ravel() > 1e-4)
        was, part, c = c.reshape(-1, 3)[at], cover.ravel()[at, None], c.reshape(-1, 3)
        c[at] = was * (1 - part) + np.maximum(light.reshape(-1, 3)[at] * lit.ravel()[at, None], was * .95 * part)
        return c.reshape(h, w, 3)


def finish(c, i):
    """Light -> 16 bit display values, with a little noise so that smooth skies show no steps."""
    step = (np.sqrt(np.clip(c, 0, 1)) * 65535).astype(np.uint16)
    noise = np.random.default_rng(i).random(c.shape[:2] + (1,), np.float32) - .5
    return np.clip(DISPLAY[step] + 256 * noise + .5, 0, 65535).astype('<u2')


def sheet(scene, results, path, w=400, h=700):
    """Parts of six pictures at full size: above as they came, below finished. Shown is the part with the most snow."""
    rows = []
    for i, (was, now) in sorted(results.items()):
        H, W = was.shape[:2]
        part = np.zeros((H // 20 + 1, W // 20 + 1), np.float32)
        if scene.amount:
            f = scene.flakes[i]
            inside = (f[:, 0] >= 0) & (f[:, 0] < W) & (f[:, 1] >= 0) & (f[:, 1] < H) & (f[:, 6] > scene.focus[i] * .5)
            dark = 1 - cv2.cvtColor(now, cv2.COLOR_RGB2GRAY)[f[inside, 1].astype(int), f[inside, 0].astype(int)] / 255
            np.add.at(part, (f[inside, 1].astype(int) // 20, f[inside, 0].astype(int) // 20), f[inside, 5] * f[inside, 4] * dark ** 2)
        b, a = min(h, H), min(w, W)
        total = cv2.filter2D(part, -1, np.ones((b // 20, a // 20), np.float32), anchor=(0, 0), borderType=cv2.BORDER_CONSTANT)
        total = total[:(H - b) // 20 + 1, :(W - a) // 20 + 1]
        y, x = (20 * q for q in np.unravel_index(total.argmax(), total.shape))
        rows.append(np.vstack([was[y:y + b, x:x + a], np.zeros((8, a, 3), np.uint8), now[y:y + b, x:x + a]]))
    cv2.imwrite(path, cv2.cvtColor(np.hstack(rows), cv2.COLOR_RGB2BGR))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--clip', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--amount', type=float, default=1.0, help='amount of snow, 0 for none')
    ap.add_argument('--light', type=float, default=1.0, help='strength of the better exposure, 0 leaves it alone')
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--sheet', help='picture with full size parts of the result')
    ap.add_argument('--model', default=MODEL, help='file of the depth model')
    a = ap.parse_args()
    if os.path.realpath(a.clip) == os.path.realpath(a.out):
        sys.exit('--clip and --out are the same file.')
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    cv2.setNumThreads(THREADS)
    start = time.time()
    scene = Scene(a.clip, a.model, a.amount, a.light, a.seed)
    w, h = scene.info['w'], scene.info['h']
    cv2.setNumThreads(1)
    t = time.time()
    vf = 'scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int,format=yuv420p'
    p = subprocess.Popen(['ffmpeg', '-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-s', f'{w}x{h}', '-framerate', scene.info['rate'],
                          '-i', '-', '-i', a.clip, '-map', '0:v', '-map', '1:a?', '-vf', vf, '-c:v', 'libx264', '-threads', '1', '-preset', 'fast', '-crf', '12',
                          '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
                          '-c:a', 'copy', '-movflags', '+faststart', a.out], stdin=subprocess.PIPE)
    show = {round((k + .5) * scene.n / 6) for k in range(6)} if a.sheet else ()
    kept, jobs, done = {}, [], 0

    def put(pic, job):
        nonlocal done
        out = job.result()
        if done in show:
            kept[done] = pic, (out >> 8).astype(np.uint8)
        try:
            p.stdin.write(out.tobytes())
        except BrokenPipeError:
            sys.exit('ffmpeg could not write the clip.')
        done += 1
    with ThreadPoolExecutor(THREADS) as pool:
        for i, pic in enumerate(frames(a.clip, scene.info, w, h)):
            jobs.append((pic, pool.submit(lambda q, k: finish(scene.picture(q, k), k), pic, i)))
            if len(jobs) > THREADS + 1:
                put(*jobs.pop(0))
        for j in jobs:
            put(*j)
    p.stdin.close()
    if p.wait():
        sys.exit('ffmpeg could not write the clip.')
    print(f'  {"pictures":<22}{time.time() - t:6.1f} s')
    if a.sheet:
        sheet(scene, kept, a.sheet)
    print(f'{a.out}: {done} pictures in {time.time() - start:.0f} s')


if __name__ == '__main__':
    main()
