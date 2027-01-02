"""Gives the camera one even walking pace, as if somebody really walked around the bike.

    pip install numpy opencv-python-headless onnxruntime py7zr        (ffmpeg must be installed too)
    python flow.py --clip one_take.mp4 --out flow.mp4 [--seconds 10] [--fps 30] [--pace 5,9,18,11,1] [--steady 0.35]

Generated clips creep, rush and nearly stop again. This measures how far the picture moves from one to the next, lays a
single smooth curve over the whole way (calm at the start, fastest along the side, gently to a stop at the end) and
draws the pictures that are needed for it with a small network (RIFE). Then it takes sudden changes of direction out
of the camera, for which it uses a narrow border of the picture. Run it after onetake.py and letters.py and before
snow.py, as the snow has to fall at its own speed.

--pace is the speed at the start, before the side, along the side, after it and at the end. Only the proportions count.
"""
import argparse
import sys
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

from even import MODEL, Colours, network, steps
from letters import read, write

WHERE = (0, 0.15, 0.5, 0.85, 1)             # the places of the five speeds, as parts of the whole way
ROOM = (0.025, 0.025, 0.03, 0.012)          # how far a picture may be moved for a calm camera: right, down, growth, turn
STIFF = 3                                   # only how fast the search for that path gets there
NEAR = 0.4                                  # thousandths of the width that nobody sees
SLOW = 24                                   # over how many pictures the enlargement for it comes and goes
WIDE = 540                                  # width at which the movement of the camera is measured


def bell(x, sigma):
    """x smoothed over time; the ends go on in a straight line, so that they stay where they are."""
    r = int(4 * sigma) + 1
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    far = np.arange(r, 0, -1)
    full = np.r_[2 * x[0] - x[np.minimum(far, len(x) - 1)], x, 2 * x[-1] - x[np.maximum(len(x) - 1 - far[::-1], 0)]]
    return np.convolve(full, k / k.sum(), 'valid')


def curve(pace):
    """Smooth speed over the way (0..1) through the five given values, never below the lowest of them."""
    at, v = np.linspace(0, 1, 2001), np.array(pace, float)
    s = np.interp(at, WHERE, v)
    return np.maximum(bell(s, 120), v.min())


def timing(s, count, pace):
    """For every new picture the place in the old clip, in pictures: 12.3 lies between the pictures 12 and 13."""
    way = np.r_[0, np.cumsum(np.maximum(s, 0.05))]
    at = np.linspace(0, 1, 2001)
    time = np.r_[0, np.cumsum(1 / ((curve(pace)[1:] + curve(pace)[:-1]) / 2))]
    there = np.interp(np.linspace(0, time[-1], count), time, at) * way[-1]
    return np.interp(there, way, np.arange(len(way)))


def camera(light):
    """Movement of the whole view between each two pictures: right, down (both in picture widths), growth, turn.

    All points count, those in the middle most. (Looking for the largest group that agrees would jump between the bike
    and the trees behind it, as they move at different speeds.)
    """
    h, w = light[0].shape
    small = [cv2.resize(p, (WIDE, round(WIDE * h / w)), interpolation=cv2.INTER_AREA) for p in light]
    y, x = np.mgrid[8:small[0].shape[0]:12, 8:WIDE:12]
    u, v = (x.ravel() - WIDE / 2) / WIDE, (y.ravel() - small[0].shape[0] / 2) / WIDE
    weight = np.exp(-(u ** 2 + v ** 2) / 0.3)
    one, no = np.ones_like(u), np.zeros_like(u)
    rows = np.r_[np.c_[one, no, u, -v], np.c_[no, one, v, u]]          # shift right, shift down, growth, turn

    def measure(k):
        f = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM).calc(small[k], small[k + 1], None)[y, x] / WIDE
        seen, much = np.r_[f[..., 0].ravel(), f[..., 1].ravel()], np.r_[weight, weight]
        for _ in range(5):                                             # points far off the rest lose their say
            m = np.linalg.lstsq(rows * much[:, None] ** 0.5, seen * much ** 0.5, rcond=None)[0]
            off = np.hypot(*(seen - rows @ m).reshape(2, -1))
            much = np.tile(weight / np.maximum(1, off / (2 * np.median(off) + 1e-6)), 2)
        return m
    with ThreadPoolExecutor(3) as pool:
        return np.array(list(pool.map(measure, range(len(small) - 1))))


def steady(light, span):
    """For every picture the small move that takes the jerks out of the camera, never more than ROOM.

    It is the smoothest path that stays this close to the real one; jerks shorter than about span pictures go.
    """
    path = np.r_[np.zeros((1, 4)), np.cumsum(camera(light), 0)]
    n = len(path)
    bend = np.diff(np.eye(n), 3, axis=0)
    pull = span ** 6 * bend.T @ bend
    free, give = np.linalg.inv(np.eye(n) + pull + STIFF * np.eye(n)), np.zeros((n, 4))
    kept = given = np.zeros((n, 4))
    for _ in range(400):
        give = free @ (STIFF * (kept - given) - pull @ path)
        kept = np.clip(give + given, -np.array(ROOM), ROOM)
        given = given + give - kept
    return kept


def apply(pics, move, h, w):
    """Moves the pictures (as stored) as steady() says and enlarges them where needed, slowly in and out, to hide the edges."""
    right, down, size, turn = move.T
    need = np.exp(-np.minimum(size, 0)) * (1 + np.abs(turn) * h / w) / (1 - 2 * np.maximum(np.abs(right), np.abs(down) * w / h)) + 0.003
    reach = min(SLOW, len(need) // 2)
    wide = np.pad(need, 2 * reach, mode='edge')
    wide = np.lib.stride_tricks.sliding_window_view(wide, 2 * reach + 1).max(1)
    k = np.hanning(2 * reach + 3)[1:-1]
    grow = np.convolve(wide, k / k.sum(), 'valid')

    def one(n):
        p = pics[n]
        m = cv2.getRotationMatrix2D((w / 2, h / 2), -np.degrees(turn[n]), grow[n] * np.exp(size[n]))
        m[:, 2] += right[n] * w * grow[n], down[n] * w * grow[n]
        small = m.copy()
        small[:, 2] = (m[:, 2] + m[:, :2] @ (0.5, 0.5) - 0.5) / 2
        p[:h] = cv2.warpAffine(p[:h], m, (w, h), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REFLECT)
        for c in p[h:].reshape(2, h // 2, w // 2):
            c[:] = cv2.warpAffine(c, small, (w // 2, h // 2), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(one, range(len(pics))))
    print(f'camera calmed; for it the pictures are enlarged by {100 * (grow.min() - 1):.1f} to {100 * (grow.max() - 1):.1f} percent')
    return pics


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--clip', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--seconds', type=float, default=10)
    ap.add_argument('--fps', type=float, default=30)
    ap.add_argument('--pace', default='5,9,18,11,1', help='five speeds, see above')
    ap.add_argument('--steady', type=float, default=0.35, help='over how many seconds the camera is calmed, 0 = not at all')
    ap.add_argument('--model', default=MODEL, help='where the network is, or is to be kept')
    a = ap.parse_args()
    pace = [float(v) for v in a.pace.split(',')]
    if len(pace) != len(WHERE) or min(pace) <= 0:
        ap.error('--pace takes five speeds above 0, such as 5,9,18,11,1')
    pics, form = read(a.clip)
    h, w = form['height'], form['width']
    s = steps(pics[:, :h])
    place = timing(s, round(a.seconds * a.fps), pace)
    net, colours = network(a.model), Colours(form)
    new, kept = [], {}
    for n, t in enumerate(place):
        k = min(int(t), len(pics) - 2)
        for i in (k, k + 1):
            if i not in kept:
                kept[i] = colours.rgb(pics[i])
        for i in [i for i in kept if i < k]:
            del kept[i]
        part = t - k
        near = min(0.25, NEAR / max(s[k], 0.01))       # a picture of the clip that is as good as in place is taken as it is
        new.append(kept[k] if part < near else kept[k + 1] if part > 1 - near else net(kept[k], kept[k + 1], part))
        new[-1] = colours.stored(new[-1])
        if n % 60 == 59:
            print(f'{n + 1} of {len(place)} pictures', flush=True)
    new = np.stack(new)
    if a.steady:
        move = steady(new[:, :h], a.steady * a.fps)
        new = apply(new, move, h, w)
    write(a.out, new, form, a.fps, a.clip)
    now = steps(new[:, :h])
    print(f'{a.out}: {len(new)} pictures. Largest change of speed from one picture to the next: '
          f'{np.abs(np.diff(s)).max():.1f} before, {np.abs(np.diff(now)).max():.1f} now')


if __name__ == '__main__':
    sys.exit(main())
