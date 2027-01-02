"""Puts back pictures that a video service has dropped, so that the camera moves evenly.

    pip install numpy opencv-python-headless onnxruntime py7zr        (ffmpeg must be installed too)
    python even.py --clip in.mp4 --out out.mp4 [--fps 30]

Some services make 25 pictures a second and hand over 24. Once a second one is missing, and there the camera takes a
double step: a small hitch that shows when it moves fast. This finds the steps that are about twice as long as those
around them and draws the missing picture from its two neighbours with a small network (RIFE). Run it on the clip as
it came, before onetake.py. A jump to another view is left alone, that is onetake.py's work.

Without --fps the clip keeps its length, so 24 pictures a second become 25 again and the sound still fits.
"""
import argparse
import hashlib
import os
import shutil
import sys
import tempfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

from letters import read, write

LEAST, MOST = 1.45, 2.7                     # a step this many times longer than the usual one is a double step; above that it is a jump
SMALL = 270                                 # width at which the movement is measured
MODEL = os.path.expanduser('~/.cache/bike-reel/rife_v4.26.onnx')
MODEL_URL = 'https://github.com/AmusementClub/vs-mlrt/releases/download/external-models/rife_v4.26.7z'
MODEL_IN = 'rife_v2/rife_v4.26.onnx'        # the file inside that archive
MODEL_SUM = 'af25762dfec02a4bbb949decea63988b01fa56c46c0ff9dc66ac8e2f12cbb661'


def steps(light):
    """Length of the movement between each two pictures, in thousandths of the picture width."""
    h, w = light[0].shape
    small = [cv2.resize(p, (SMALL, round(SMALL * h / w)), interpolation=cv2.INTER_AREA) for p in light]

    def one(k):
        f = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM).calc(small[k], small[k + 1], None)
        return np.median(np.hypot(f[..., 0], f[..., 1])) / SMALL * 1000
    with ThreadPoolExecutor(3) as pool:
        return np.array(list(pool.map(one, range(len(small) - 1))))


def double(s):
    """Numbers of the pictures after which one is missing, counted from 0."""
    out = []
    for k in range(len(s)):
        near = np.r_[s[max(0, k - 3):k], s[k + 1:k + 4]]
        if len(near) and LEAST * np.median(near) < s[k] < MOST * np.median(near) and s[k] - np.median(near) > 0.4:
            out.append(k)
    return out


def network(path):
    """The network as a function: two pictures (height, width, red green blue, 0..1) -> one between them, usually half way."""
    import onnxruntime as ort
    if not os.path.exists(path):
        try:
            import py7zr
        except ImportError:
            sys.exit('To unpack the network, py7zr is needed once: pip install py7zr')
        print('fetching the network for missing pictures (20 MB, only once) ...', flush=True)
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with tempfile.TemporaryDirectory(dir=os.path.dirname(os.path.abspath(path))) as d:
            try:
                urllib.request.urlretrieve(MODEL_URL, os.path.join(d, 'a.7z'))
            except OSError as e:
                sys.exit(f'The network could not be fetched ({e}). Get {MODEL_URL} by hand and save {MODEL_IN} from it as {path}.')
            with py7zr.SevenZipFile(os.path.join(d, 'a.7z')) as z:
                z.extract(path=d, targets=[MODEL_IN])
            with open(os.path.join(d, MODEL_IN), 'rb') as f:
                if hashlib.sha256(f.read()).hexdigest() != MODEL_SUM:
                    sys.exit('The network that was fetched is not the expected file. Nothing was done.')
            os.replace(os.path.join(d, MODEL_IN), path)
    opt = ort.SessionOptions()
    opt.log_severity_level = 3
    net = ort.InferenceSession(path, opt, providers=['CPUExecutionProvider'])

    def between(a, b, part=0.5):
        h, w = a.shape[:2]
        wide = lambda p: cv2.copyMakeBorder(p, 0, -h % 64, 0, -w % 64, cv2.BORDER_REPLICATE).transpose(2, 0, 1)
        a, b = wide(a), wide(b)
        x = np.concatenate([a, b, np.full((1, *a.shape[1:]), part, np.float32)])[None].astype(np.float32)
        return net.run(None, {'input': x})[0][0].transpose(1, 2, 0)[:h, :w]
    return between


class Colours:
    """From the stored planes (brightness and two small colour planes) to red, green, blue and back, without loss of tone."""

    def __init__(self, form):
        r, b = (0.299, 0.114) if form.get('color_space') in ('smpte170m', 'bt470bg') else (0.2126, 0.0722)
        m = np.array([[r, 1 - r - b, b], [0, 0, 0], [0, 0, 0]])
        m[1], m[2] = (np.eye(3)[2] - m[0]) / (2 * (1 - b)), (np.eye(3)[0] - m[0]) / (2 * (1 - r))
        full = form.get('color_range') == 'pc'
        self.m, self.low, self.span = m, np.array([0 if full else 16, 128, 128]), np.array([255, 255, 255] if full else [219, 224, 224])
        self.h = form['height']

    def rgb(self, p):
        h, w = self.h, p.shape[1]
        planes = [p[:h]] + [cv2.resize(c, (w, h), interpolation=cv2.INTER_LINEAR) for c in p[h:].reshape(2, h // 2, w // 2).astype(np.float32)]
        return ((np.stack(planes, -1) - self.low) / self.span @ np.linalg.inv(self.m).T).astype(np.float32)

    def stored(self, rgb):
        h, w = self.h, rgb.shape[1]
        y = np.clip(rgb, 0, 1) @ self.m.T * self.span + self.low
        out = np.empty((h * 3 // 2, w), np.uint8)
        out[:h] = np.clip(y[..., 0] + 0.5, 0, 255)
        for c, o in zip((1, 2), out[h:].reshape(2, h // 2, w // 2)):
            o[:] = np.clip(cv2.resize(y[..., c], (w // 2, h // 2), interpolation=cv2.INTER_AREA) + 0.5, 0, 255)
        return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--clip', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--fps', type=float, help='pictures a second of the result (default: the clip keeps its length)')
    ap.add_argument('--model', default=MODEL, help='where the network is, or is to be kept')
    a = ap.parse_args()
    pics, form = read(a.clip)
    h, n = form['height'], len(pics)
    gaps = double(steps(pics[:, :h]))
    if not gaps and not a.fps:
        shutil.copyfile(a.clip, a.out)
        return print(f'The camera moves evenly, no picture is missing. {a.out} is a plain copy.')
    net, colours, new = network(a.model) if gaps else None, Colours(form), []
    for k in gaps:
        p = colours.stored(net(colours.rgb(pics[k]), colours.rgb(pics[k + 1])))
        there, on = steps([pics[k][:h], p[:h], pics[k + 1][:h]])
        ok = 0.3 < there / (there + on) < 0.7                               # it has to lie about half way
        print(f'after picture {k + 1}: ' + ('one picture added' if ok else 'left alone, the picture for it is not half way'), flush=True)
        new += [(k + 1, p)] if ok else []
    if new:
        pics = np.insert(pics, [k for k, _ in new], [p for _, p in new], axis=0)
    num, den = (int(v) for v in form['r_frame_rate'].split('/'))
    rate = num / den * len(pics) / n
    rate = a.fps or (round(rate) if abs(rate - round(rate)) < 0.01 * rate else round(rate, 3))
    write(a.out, pics, form, rate, a.clip)
    print(f'{n} pictures became {len(pics)}, at {rate:g} a second: {a.out}')


if __name__ == '__main__':
    main()
