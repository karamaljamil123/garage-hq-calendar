"""Turns a generated clip that jumps from view to view into one unbroken camera move.

Video models like to cut, even when asked for a single take. The bike does not move, so the gap between the last
picture before a jump and the first one after it can be closed by a camera move that glides from one view to the
other. Bike and surroundings move as separate layers, each one bent between matching points.

    pip install numpy opencv-python-headless pillow scipy onnxruntime        (ffmpeg must be installed too)
    python onetake.py find clip.mp4 work/           finds the jumps, writes work/joins.json and work/pair_N.png
    python onetake.py look work/                    writes work/look_N.png: six steps of every camera move, quickly
    python onetake.py join work/ one_take.mp4       makes the camera moves and the finished clip

"find" suggests matching points. Look at pair_N.png (both pictures with rulers, points numbered) and correct
joins.json where a pair is wrong or a part of the bike has no point; 20 to 40 points spread over the whole bike are good.
Where the two views are very different it finds none, then all points have to be set by hand.
One entry of joins.json, all values in pixels of the clip:

    a, b       last picture before and first picture after the jump, counted from 0
    frames     how many pictures the camera move gets, about 20
    bike       [[xa, ya, xb, yb], ...]  the same spot of the bike before and after
    ground     the same for the surroundings; four corners and the horizon are enough, they only have to look right
    fade       when the picture changes from the first to the second view, as parts of the move
    under      optional, {"a": [[x0, x1, y], ...]}: in a close-up the cut-out may miss low parts. Everything between
               the upper outline of the bike and y then counts as bike, for the columns x0 to x1
    front      optional, a part that sticks out to the camera, such as a handlebar, and slides over the rest:
               {"shape": [[x, y], ...] in picture a, "pts": like bike, "gone": when it has left the picture}
"""
import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
from multiprocessing import Pool

import cv2
import numpy as np

cv2.setNumThreads(1)
STEP = 12                                   # the bending is worked out on a grid this wide, in pixels
JUMP = 2.2                                  # a picture that differs this many times more than its neighbours is a jump


def light(a):
    return np.power(a, 2.2)


def display(a):
    return np.power(np.clip(a, 0, 1), 1 / 2.2)


def soft(x):
    return x * x * (3 - 2 * x)


def run(*cmd):
    return subprocess.run(['ffmpeg', '-v', 'error', '-y', *cmd], check=True)


# ------------------------------------------------------------------------------------ bending and layers
def kernel(r2):
    return np.where(r2 > 0, r2 * np.log(np.maximum(r2, 1e-9)), 0)


class Bend:
    """Smooth map that carries every point of src to its partner in dst (thin plate spline)."""

    def __init__(self, src, dst, loose=0.0):
        src, dst = np.asarray(src, float) / 1000, np.asarray(dst, float) / 1000
        n = len(src)
        a = np.zeros((n + 3, n + 3))
        a[:n, :n] = kernel(((src[:, None] - src[None]) ** 2).sum(-1)) + loose * np.eye(n)
        a[:n, n:] = np.c_[np.ones(n), src]
        a[n:, :n] = a[:n, n:].T
        self.src, self.c = src, np.linalg.solve(a, np.r_[dst, np.zeros((3, 2))])

    def __call__(self, q):
        q = np.asarray(q, float) / 1000
        flat = q.reshape(-1, 2)
        k = kernel(((flat[:, None] - self.src[None]) ** 2).sum(-1))
        return ((k @ self.c[:-3] + np.c_[np.ones(len(flat)), flat] @ self.c[-3:]) * 1000).reshape(q.shape)

    def field(self, w, h):
        """For every pixel of the new picture: where it comes from."""
        x, y = np.meshgrid(np.arange(0, w + STEP, STEP), np.arange(0, h + STEP, STEP))
        coarse = self(np.stack([x, y], -1)).astype(np.float32)
        x, y = np.meshgrid(np.arange(w, dtype=np.float32) / STEP, np.arange(h, dtype=np.float32) / STEP)
        return cv2.remap(coarse, x, y, cv2.INTER_LINEAR)


class Layer:
    """Picture with its cover, and smaller copies for when it is shrunk. hole: places where it is only guessed."""

    def __init__(self, rgb, cover, hole=None):
        h, w = cover.shape
        self.hole, self.copies = hole, [np.dstack([rgb * cover[..., None], cover]).astype(np.float32)]
        for k in (2, 4):
            self.copies.append(cv2.resize(self.copies[0], (w // k, h // k), interpolation=cv2.INTER_AREA))

    def get(self, f, border, doubt=1.0):
        """The layer seen through the field f, and how much it may say at every pixel: less towards its own border,
        and less where it is only guessed, as far as doubt says."""
        h, w = f.shape[:2]
        some = f[::8, ::8]
        shrink = np.sqrt(abs(np.median(np.diff(some[..., 0], axis=1)) * np.median(np.diff(some[..., 1], axis=0)))) / 8
        z = float(np.clip(np.log2(max(shrink, 1)), 0, 1.999))
        out = 0
        for level, part in ((int(z), 1 - z % 1), (int(z) + 1, z % 1)):
            if part > 1e-3:
                g = (f + 0.5) / 2 ** level - 0.5
                out = out + part * cv2.remap(self.copies[level], g[..., 0], g[..., 1],
                                             cv2.INTER_LINEAR if level else cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
        d = np.minimum(np.minimum(f[..., 0] + 0.5, w - 0.5 - f[..., 0]), np.minimum(f[..., 1] + 0.5, h - 0.5 - f[..., 1]))
        # a few pixels past its border a picture goes on with its edge; where no picture reaches, the nearest one decides
        say = soft(np.clip((d + 8) / max(border, 1e-3), 0, 1)) + 1e-3 * np.exp(np.clip(d, -300, 0) / 12)
        if self.hole is not None:
            say = say * (1 - doubt * cv2.remap(self.hole, f[..., 0], f[..., 1], cv2.INTER_LINEAR, borderValue=0))
        return out, say


def clean_edge(rgb, m):
    """Edge pixels take the colour of the bike just inside, so no old background travels with it."""
    w = np.clip((m - 0.9) * 10, 0, 1)
    near = cv2.GaussianBlur(w, (0, 0), 4)[..., None]
    k = np.clip((0.95 - m) / 0.3, 0, 1)[..., None] * (near > 0.02)
    return rgb * (1 - k) + k * cv2.GaussianBlur(rgb * w[..., None], (0, 0), 4) / np.maximum(near, 0.02)


def without_bike(rgb, m):
    """The surroundings, with the place of the bike filled in from around it."""
    h, w = m.shape
    hole = cv2.dilate(m, np.ones((15, 15))) > 0.08
    small = cv2.resize(display(rgb), (w // 4, h // 4), interpolation=cv2.INTER_AREA)
    gap = cv2.resize(hole.astype(np.uint8), (w // 4, h // 4), interpolation=cv2.INTER_NEAREST)
    f = cv2.inpaint((small * 255).astype(np.uint8), gap, 5, cv2.INPAINT_TELEA).astype(np.float32) / 255
    f = light(cv2.resize(cv2.GaussianBlur(f, (0, 0), 2), (w, h), interpolation=cv2.INTER_CUBIC).clip(0, 1))
    k = cv2.GaussianBlur(hole.astype(np.float32), (0, 0), 3)[..., None]
    return rgb * (1 - k) + f * k


def between(p, q, w, core):
    """Where the points are after the part w of the way: an even zoom along a straight path, the rest follows."""
    a, b = core[0] - core[0].mean(0), core[1] - core[1].mean(0)
    s = np.sqrt((b ** 2).sum() / (a ** 2).sum())
    t = core[1].mean(0) - s * core[0].mean(0)
    if abs(1 - s) > 0.02:
        still = t / (1 - s)                 # the point that stays where it is while the picture grows or shrinks
        z = s ** w
        return (p - still) * z + still + (q - (p - still) * s - still) * (z - 1) / (s - 1)
    return p + t * w + (q - p - t) * w


# ------------------------------------------------------------------------------------ one camera move
class Move:
    def __init__(self, folder, j, quiet=False):
        self.folder, self.j, self.n = folder, j, j['frames']
        a, b = j['a'], j['b']
        self.A, self.B = self.picture(a), self.picture(b)
        self.h, self.w = self.A.shape[:2]
        self.ma, self.mb = self.cover(a, 'a'), self.cover(b, 'b')
        pts = np.array(j['bike'], float)
        self.core = pts[:, :2], pts[:, 2:]
        self.p, self.q = self.core
        found = [self.more_points(reach) for reach in (32, 14)]
        g = np.array(j['ground'], float)
        self.gp, self.gq = g[:, :2], g[:, 2:]
        one = np.ones((self.h, self.w), np.float32)

        def gap(m):
            return cv2.GaussianBlur((cv2.dilate(m, np.ones((19, 19))) > 0.05).astype(np.float32), (0, 0), 4)
        self.back = [Layer(without_bike(x, m), one, gap(m)) for x, m in ((self.A, self.ma), (self.B, self.mb))]
        front, A = j.get('front'), self.A
        self.front = None
        if front:
            m = np.zeros((self.h, self.w), np.uint8)
            cv2.fillPoly(m, [np.array(front['shape'], np.int32)], 255)
            m = cv2.GaussianBlur(m, (0, 0), 1.1).astype(np.float32) / 255
            pts = np.array(front['pts'], float)
            self.front, self.fp, self.fq = Layer(A, m), pts[:, :2], pts[:, 2:]
            hole = (m > 0.02).astype(np.uint8)          # what lies behind it is filled in from the parts next to it
            f = cv2.inpaint((display(A) * 255).astype(np.uint8), cv2.dilate(hole, np.ones((9, 9))), 7, cv2.INPAINT_TELEA)
            k = cv2.GaussianBlur(cv2.dilate(hole.astype(np.float32), np.ones((5, 5))), (0, 0), 1.5)[..., None]
            A = A * (1 - k) + light(f.astype(np.float32) / 255) * k
        self.bike = [Layer(clean_edge(x, m), m) for x, m in ((A, self.ma), (self.B, self.mb))]
        self.speeds()
        if not quiet:
            print(f'jump at picture {b}: {len(self.core[0])} points given, {found[-1]} more found, {self.steps()} steps per picture', flush=True)

    def file(self, i):
        return os.path.join(self.folder, 'f', f'{i + 1:04d}.png')

    def picture(self, i):
        return light(cv2.cvtColor(cv2.imread(self.file(i)), cv2.COLOR_BGR2RGB).astype(np.float32) / 255)

    def cover(self, i, side):
        m = cv2.imread(os.path.join(self.folder, f'm_{i}.png'), 0).astype(np.float32) / 255
        m = np.clip((m - 0.03) / 0.94, 0, 1)            # 99 % solid is solid, or bright snow shines through black parts
        for x0, x1, y in self.j.get('under', {}).get(side, []):
            for x in range(x0, min(x1, m.shape[1])):
                top = np.flatnonzero(m[:int(m.shape[0] * 0.67), x] > 0.5)
                if len(top):
                    m[top[0]:y, x] = 1
        return cv2.GaussianBlur(m, (0, 0), 1) if self.j.get('under', {}).get(side) else m

    def more_points(self, reach):
        """The given points bring both pictures roughly together; there the flow finds many more pairs."""
        w, h = self.w, self.h
        t = Bend(self.q, self.p, 1e-4)
        f = t.field(w, h)

        def even(x):                                    # same brightness and contrast everywhere
            g = display(x).mean(-1).astype(np.float32)
            d = g - cv2.GaussianBlur(g, (0, 0), 12)
            return np.clip(d / (np.sqrt(cv2.GaussianBlur(d * d, (0, 0), 12)) + 0.02) * 45 + 128, 0, 255).astype(np.uint8)
        a = even(cv2.remap(self.A, f[..., 0], f[..., 1], cv2.INTER_LINEAR))
        ma = cv2.remap(self.ma, f[..., 0], f[..., 1], cv2.INTER_LINEAR, borderValue=0)
        b = even(self.B)
        flow = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
        flow.setFinestScale(1)
        flow.setVariationalRefinementAlpha(40)
        go, back = flow.calc(b, a, None), flow.calc(a, b, None)
        y, x = np.mgrid[0:h, 0:w].astype(np.float32)
        miss = np.hypot(*np.moveaxis(go + cv2.remap(back, x + go[..., 0], y + go[..., 1], cv2.INTER_LINEAR), -1, 0))

        def patch(g, x, y):
            z = cv2.getRectSubPix(g, (24, 24), (float(x), float(y))).astype(float)
            return (z - z.mean()) / (z.std() + 6)
        p, q = [], []
        for y in range(20, h, 40):
            for x in range(20, w, 40):
                s = np.s_[max(y - 12, 0):y + 12, max(x - 12, 0):x + 12]
                v = np.median(go[s].reshape(-1, 2), 0)
                if min(self.mb[s].min(), ma[s].min()) < 0.9 or np.median(miss[s]) > 3 or np.hypot(*v) > reach:
                    continue
                if (patch(a, x + v[0], y + v[1]) * patch(b, x, y)).mean() > 0.45:
                    q.append((x, y))
                    p.append(t(np.array([[x + v[0], y + v[1]]]))[0])
        self.p, self.q = self.core
        if q:                                           # a given point gives way where the flow is sure
            p, q = np.array(p, float), np.array(q, float)
            far = np.array([np.hypot(*(q - c).T).min() > 28 for c in self.q])
            self.p, self.q = np.r_[self.p[far], p], np.r_[self.q[far], q]
        return len(q)

    def speeds(self):
        """How fast bike and surroundings move right before and after the jump, so the move starts and ends like that."""
        last = len(glob.glob(os.path.join(self.folder, 'f', '*.png'))) - 1

        def drift(i, k, where, pts):
            k = min(max(i + k, 0), last)
            if k == i or not len(pts):
                return np.zeros_like(pts)
            g, n = cv2.imread(self.file(i), 0), cv2.imread(self.file(k), 0)
            p = cv2.goodFeaturesToTrack(g, 500, 0.004, 9, mask=(where * 255).astype(np.uint8))
            if p is None or len(p) < 8:
                return np.zeros_like(pts)
            q, ok, e = cv2.calcOpticalFlowPyrLK(g, n, p, None, winSize=(31, 31), maxLevel=3)
            ok = (ok[:, 0] == 1) & (e[:, 0] < 20)
            m = cv2.estimateAffinePartial2D(p[ok], q[ok], ransacReprojThreshold=3)[0] if ok.sum() > 7 else None
            if m is None:
                return np.zeros_like(pts)
            v = (pts @ m[:, :2].T + m[:, 2] - pts) / (k - i)
            return v * np.minimum(1, 18 / np.maximum(np.hypot(*v.T), 1e-6))[:, None]
        a, b = self.j['a'], self.j['b']
        on = [cv2.erode(m, np.ones((9, 9))) > 0.9 for m in (self.ma, self.mb)]
        off = [cv2.dilate(m, np.ones((15, 15))) < 0.05 for m in (self.ma, self.mb)]
        self.v = drift(a, -3, on[0], self.p), drift(b, 3, on[1], self.q)
        self.gv = drift(a, -3, off[0], self.gp), drift(b, 3, off[1], self.gq)
        self.fv = drift(a, -3, on[0], self.fp) if self.front else None

    def view(self, u):
        """The picture at the part u of the move, in linear light."""
        w = soft(u)
        h0, h1 = self.n * (u ** 3 - 2 * u * u + u), self.n * (u ** 3 - u * u)
        f0, f1 = self.j.get('fade', (0.25, 0.6))
        c = float(soft(np.clip((w - f0) / (f1 - f0), 0, 1)))

        def mix(layers, p, q, v, loose):
            at = between(p, q, w, self.core) + h0 * v[0] + h1 * v[1]
            # close to either end its own picture decides everywhere, so nothing of the other one is left that could vanish
            (x, sx), (y, sy) = [l.get(Bend(at, s, loose).field(self.w, self.h), 110 * min(1, e / 0.2), min(1, e / 0.35))
                                for l, s, e in zip(layers, (p, q), (w, 1 - w))]
            kx = sx * np.maximum(1 - c, np.clip(1 - sy, 1e-4, 1)) + 1e-9
            ky = sy * np.maximum(c, np.clip(1 - sx, 1e-4, 1)) + 1e-9
            return (x * kx[..., None] + y * ky[..., None]) / (kx + ky)[..., None]
        back = mix(self.back, self.gp, self.gq, self.gv, 1e-4)[..., :3]
        bike = mix(self.bike, self.p, self.q, self.v, 2e-4)
        out = np.clip(bike[..., :3], 0, None) + back * (1 - np.clip(bike[..., 3:], 0, 1))
        if self.front and w < self.j['front']['gone']:
            at = between(self.fp, self.fq, w, self.core) + h0 * self.fv
            x, say = self.front.get(Bend(at, self.fp, 1e-3).field(self.w, self.h), 60 * min(1, w / 0.2))
            x = x * (say * np.clip((self.j['front']['gone'] - w) / 0.18, 0, 1))[..., None]
            out = np.clip(x[..., :3], 0, None) + out * (1 - np.clip(x[..., 3:], 0, 1))
        return out

    def frame(self, k, steps):
        """Picture k (from 1) of the move with the blur of a shutter that is open for half the time."""
        part = np.linspace(-0.25, 0.25, steps) if steps > 1 else (0,)
        out = sum(self.view(float(np.clip((k + d) / (self.n + 1), 0, 1))) for d in part) / steps
        return (display(out) * 255 + 0.5).astype(np.uint8)[..., ::-1]

    def steps(self):
        """So many steps per picture that nothing on the bike moves more than about a pixel from one to the next."""
        u = np.arange(0, 1.0001, 1 / (self.n + 1))
        at = np.array([between(self.p, self.q, soft(x), self.core) for x in u])
        inside = ((at > 0) & (at < (self.w, self.h))).all(-1)
        fast = np.hypot(*np.moveaxis(np.diff(at, axis=0), -1, 0))[inside[1:]].max(initial=1)
        return int(np.clip(round(fast / 2), 5, 17))


# ------------------------------------------------------------------------------------------ commands
def jumps(folder):
    """Pairs (last clean picture before, first clean picture after) for every jump in a folder of pictures."""
    files = sorted(glob.glob(os.path.join(folder, '*.png')))
    small = [cv2.resize(cv2.imread(f), None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA).astype(float) for f in files]
    d = np.array([abs(x - y).mean() for x, y in zip(small, small[1:])])        # d[i]: from picture i to i + 1
    usual = np.array([np.median(d[max(0, i - 8):i + 9]) for i in range(len(d))])
    hit = np.flatnonzero((d > JUMP * usual) & (d > 4))
    out = []
    for i in hit:
        k = i + 1                                       # a picture right at the jump may be a mixture of both views
        while i > 1 and d[i - 1] > 1.5 * usual[i - 1]:
            i -= 1
        while k < len(d) - 1 and d[k] > 1.5 * usual[k]:
            k += 1
        if out and i <= out[-1][1]:
            out[-1][1] = max(out[-1][1], int(k))
        else:
            out.append([int(i), int(k)])
    return out


def suggest(folder, a, b, ma, mb):
    """Matching points on the bike that two rather different views have in common."""
    ga, gb = (cv2.imread(os.path.join(folder, 'f', f'{i + 1:04d}.png'), 0) for i in (a, b))
    sift = cv2.SIFT_create(6000, contrastThreshold=0.015)
    (ka, da), (kb, db) = (sift.detectAndCompute(g, (cv2.erode(m, np.ones((7, 7))) > 127).astype(np.uint8)) for g, m in ((ga, ma), (gb, mb)))
    if da is None or db is None or len(ka) < 8 or len(kb) < 8:
        return []
    match = cv2.BFMatcher()
    there = {m.queryIdx: m.trainIdx for m, n in match.knnMatch(da, db, 2) if m.distance < 0.85 * n.distance}
    back = {m.queryIdx: m.trainIdx for m, in match.knnMatch(db, da, 1)}
    pairs = [(i, k) for i, k in there.items() if back.get(k) == i]
    if len(pairs) < 8:
        return []
    p, q = np.float32([ka[i].pt for i, _ in pairs]), np.float32([kb[k].pt for _, k in pairs])
    _, ok = cv2.estimateAffine2D(p, q, ransacReprojThreshold=40, maxIters=20000, confidence=0.999)
    p, q = p[ok[:, 0] == 1], q[ok[:, 0] == 1]
    for _ in range(3):                                  # a pair must move like the pairs around it
        if len(p) < 8:
            return []
        keep = []
        for i in range(len(p)):
            near = np.argsort(np.hypot(*(p - p[i]).T))[1:8]
            m = np.linalg.lstsq(np.c_[p[near], np.ones(len(near))], q[near], rcond=None)[0]
            keep.append(np.hypot(*(np.r_[p[i], 1] @ m - q[i])) < 14)
        p, q = p[keep], q[keep]
    out = []                                            # spread out: no two closer than 36 pixels
    for x, y in zip(p, q):
        if all(np.hypot(*(y - o[2:])) > 36 for o in out):
            out.append(np.r_[x, y])
    return [[round(float(v)) for v in o] for o in out]


def surroundings(pts, w, h):
    """First guess for the ground points: the floor in front moves with the bike, far things move less."""
    corners = [(x, y, k) for y, k in ((0, 0.4), (h // 2, 0.5), (h, 1.0)) for x in (0, w)]
    if len(pts) < 4:
        return [[x, y, x, y] for x, y, _ in corners]
    pts = np.array(pts, float)
    p, q = pts[:, :2], pts[:, 2:]
    s = np.sqrt(((q - q.mean(0)) ** 2).sum() / ((p - p.mean(0)) ** 2).sum())
    t = q.mean(0) - s * p.mean(0)
    return [[x, y, round(x + k * (s * x + t[0] - x)), round(y + k * (s * y + t[1] - y))] for x, y, k in corners]


def read(folder):
    joins = json.load(open(os.path.join(folder, 'joins.json')))
    for n, j in enumerate(joins, 1):
        if len(j['bike']) < 4:
            sys.exit(f'Jump {n} has {len(j["bike"])} points, too few for a camera move. Look at pair_{n}.png and add points to "bike" in joins.json.')
    return joins


def pair(folder, n, j):
    """Both pictures side by side, brightened, with rulers and the numbered points."""
    out = []
    for side, i in enumerate((j['a'], j['b'])):
        im = (display((cv2.imread(os.path.join(folder, 'f', f'{i + 1:04d}.png')) / 255.0) ** 1.4) * 255).astype(np.uint8)
        for v in range(0, max(im.shape[:2]), 64):
            cv2.line(im, (v, 0), (v, im.shape[0]), (90, 90, 90), 1)
            cv2.line(im, (0, v), (im.shape[1], v), (90, 90, 90), 1)
            cv2.putText(im, str(v), (v + 2, 12), 0, 0.42, (0, 255, 255), 1)
            cv2.putText(im, str(v), (2, v + 12), 0, 0.42, (0, 255, 255), 1)
        for k, pt in enumerate(j['bike']):
            x, y = (round(v) for v in pt[2 * side:2 * side + 2])
            cv2.circle(im, (x, y), 4, (60, 60, 255), -1)
            cv2.putText(im, str(k), (x + 5, y - 4), 0, 0.5, (255, 255, 255), 2)
            cv2.putText(im, str(k), (x + 5, y - 4), 0, 0.5, (60, 60, 255), 1)
        out.append(im)
    cv2.imwrite(os.path.join(folder, f'pair_{n}.png'), np.concatenate(out, 1))


def find(a):
    from PIL import Image
    from opening import network
    os.makedirs(os.path.join(a.work, 'f'), exist_ok=True)
    run('-i', a.clip, '-fps_mode', 'passthrough', os.path.join(a.work, 'f', '%04d.png'))
    shutil.copy(a.clip, os.path.join(a.work, 'clip.mp4'))
    found = jumps(os.path.join(a.work, 'f'))
    look, joins = network(a.model), []
    for n, (i, k) in enumerate(found, 1):
        m = []
        for x in (i, k):
            im = Image.open(os.path.join(a.work, 'f', f'{x + 1:04d}.png')).convert('RGB')
            m.append((look(im) * 255).astype(np.uint8))
            cv2.imwrite(os.path.join(a.work, f'm_{x}.png'), m[-1])
        h, w = m[0].shape
        pts = suggest(a.work, i, k, *m)
        joins.append({'a': i, 'b': k, 'frames': 20, 'fade': [0.25, 0.6], 'bike': pts,
                      'ground': surroundings(pts, w, h)})
        pair(a.work, n, joins[-1])
        print(f'jump {n}: from picture {i} to {k}, {len(pts)} points suggested, see pair_{n}.png', flush=True)
    with open(os.path.join(a.work, 'joins.json'), 'w') as f:
        f.write('[\n' + ',\n'.join(json.dumps(j) for j in joins) + '\n]\n')
    if not joins:
        print('no jumps found, the clip is one take already')


def make(job):
    folder, n, j, only, steps = job
    m = Move(folder, j)
    for k in only or range(1, j['frames'] + 1):
        cv2.imwrite(os.path.join(folder, 't', f'{n}_{k:02d}.png'), m.frame(k, steps or m.steps()))
    return n


def look(a):
    joins = read(a.work)
    os.makedirs(os.path.join(a.work, 't'), exist_ok=True)
    some = [[round(x) for x in np.linspace(1, j['frames'], 6)] for j in joins]
    with Pool(3) as pool:
        for n in pool.imap(make, [(a.work, n, j, s, 1) for n, (j, s) in enumerate(zip(joins, some), 1)]):
            im = [cv2.imread(os.path.join(a.work, 't', f'{n}_{k:02d}.png')) for k in some[n - 1]]
            cv2.imwrite(os.path.join(a.work, f'look_{n}.png'), np.concatenate([np.concatenate(im[:3], 1), np.concatenate(im[3:], 1)]))
            pair(a.work, n, joins[n - 1])


def join(a):
    joins = read(a.work)
    shutil.rmtree(os.path.join(a.work, 't'), ignore_errors=True)
    shutil.rmtree(os.path.join(a.work, 's'), ignore_errors=True)
    for x in 'ts':
        os.makedirs(os.path.join(a.work, x))
    with Pool(3) as pool:
        for n in pool.imap_unordered(make, [(a.work, n, j, None, a.steps) for n, j in enumerate(joins, 1)], 1):
            print(f'camera move {n} of {len(joins)} finished', flush=True)
    order, at = [], 0
    for n, j in enumerate(joins, 1):
        order += [f'f/{i + 1:04d}.png' for i in range(at, j['a'] + 1)] + [f't/{n}_{k:02d}.png' for k in range(1, j['frames'] + 1)]
        at = j['b']
    order += [f'f/{i + 1:04d}.png' for i in range(at, len(glob.glob(os.path.join(a.work, 'f', '*.png'))))]
    for i, x in enumerate(order, 1):
        os.symlink(os.path.join('..', x), os.path.join(a.work, 's', f'{i:04d}.png'))
    run('-framerate', str(a.fps), '-i', os.path.join(a.work, 's', '%04d.png'), '-i', os.path.join(a.work, 'clip.mp4'), '-map', '0:v', '-map', '1:a?',
        '-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd,format=yuv420p', '-c:v', 'libx264', '-crf', '12', '-preset', 'medium',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-c:a', 'aac', '-b:a', '256k', '-t', str(len(order) / a.fps), a.out)
    left = jumps(os.path.join(a.work, 's'))
    print(f'{len(order)} pictures at {a.fps} a second, {len(order) / a.fps:.2f} s, in {a.out},',
          f'still jumps at pictures {[k for _, k in left]}' if left else 'no jump left')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='do', required=True)
    p = sub.add_parser('find')
    p.add_argument('clip')
    p.add_argument('work')
    p.add_argument('--model', default=os.path.expanduser('~/.cache/bike-reel/birefnet_lite.onnx'), help='folder or file of the cut-out model')
    p = sub.add_parser('look')
    p.add_argument('work')
    p = sub.add_parser('join')
    p.add_argument('work')
    p.add_argument('out')
    p.add_argument('--fps', type=int, default=30, help='pictures a second of the result; more than the clip has makes it faster')
    p.add_argument('--steps', type=int, default=0, help='steps per picture for the motion blur (default: as many as needed)')
    a = ap.parse_args()
    {'find': find, 'look': look, 'join': join}[a.do](a)


if __name__ == '__main__':
    main()
