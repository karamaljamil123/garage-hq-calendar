"""Joins the opening (the bike in a 3D program) and the clip (the bike in the snow) to one reel.

    pip install numpy pillow                (ffmpeg must be installed too)
    python finish.py --opening opening/ --clip clip.mp4 --out reel.mp4
    python finish.py --opening opening/ --clip clip.mp4 --out test.mp4 --stills 1 48 49 120

The result is 1080 x 1920 with the frame rate of the clip: two seconds of opening with the window of
the 3D program and the question drawn on top, a hard cut, then the clip with a light film look.
The sound comes from sound.py.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from functools import lru_cache

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

import sound

W, H = 1080, 1920
CUT = 2                                     # seconds of opening
RATES = [Fraction(24000, 1001), Fraction(24), Fraction(25), Fraction(30000, 1001), Fraction(30), Fraction(50),
         Fraction(60000, 1001), Fraction(60)]
# looked up among the installed fonts; the 3D program itself uses Inter (free, rsms.me/inter)
FONTS = {False: ('Inter-Regular.otf', 'Arial.ttf', 'arial.ttf', 'DejaVuSans.ttf'),
         True: ('Inter-Bold.otf', 'Arial Bold.ttf', 'arialbd.ttf', 'DejaVuSans-Bold.ttf')}


@lru_cache
def font(size, bold=False):
    for f in FONTS[bold]:
        try:
            return ImageFont.truetype(f, round(size))
        except OSError:
            continue
    return ImageFont.load_default(size)


# ------------------------------------------------------------------------- window of the 3D program
# All sizes below are the program's own pixel sizes (button 20, header 26, letters 11) and the colours
# are those of its standard theme. UI makes everything larger so that it can be read on a phone.
UI = 2.3
TOP = 116                                   # the 3D view starts here; apps cover the strip above on some phones
FINE = 4                                    # drawn this much larger and scaled down, for smooth edges
AXES = [(255, 51, 82), (139, 220, 0), (40, 144, 255)]
GREY = 61                                   # background of the 3D view


class Pen:
    """Draws on a transparent picture in the program's own pixel sizes, y counts from the 3D view down."""

    def __init__(self, w, h, y0=0):
        self.im = Image.new('RGBA', (round(w * FINE), round(h * FINE)), (0, 0, 0, 0))
        self.d, self.k, self.y0 = ImageDraw.Draw(self.im), UI * FINE, y0 * FINE

    def xy(self, pts):
        return [(x * self.k, y * self.k + self.y0) for x, y in pts]

    def box(self, x0, y0, x1, y1, fill, r=0, edge=None, corners=None):
        self.d.rounded_rectangle(self.xy([(x0, y0), (x1, y1)]), r * self.k, fill, edge, round(self.k) if edge else 0, corners=corners)

    def disc(self, x, y, r, fill=None, edge=None, width=1.0):
        self.d.ellipse(self.xy([(x - r, y - r), (x + r, y + r)]), fill, edge, round(width * self.k))

    def line(self, pts, fill, width=1.1):
        """Line with round ends."""
        pts = self.xy(pts)
        self.d.line(pts, fill, round(width * self.k), 'curve')
        r = width * self.k / 2
        for x, y in (pts[0], pts[-1]):
            self.d.ellipse((x - r, y - r, x + r, y + r), fill)

    def text(self, x, y, s, fill, anchor='lm'):
        f = font(11 * self.k)
        self.d.text(self.xy([(x, y)])[0], s, fill, f, anchor)
        return f.getlength(s) / self.k

    def done(self):
        return self.im.reduce(FINE)


def arc(x, y, rx, ry, a0, a1, n=24):
    a = np.radians(np.linspace(a0, a1, n))
    return list(zip(x + rx * np.cos(a), y + ry * np.sin(a)))


def icon(p, name, x, y, back):
    """The small symbols of the header, 14 wide, around x, y."""
    white, dim = (255, 255, 255, 255), (214, 214, 214, 255)
    if name == 'wire':
        p.line(arc(x + 1.0, y, 2.6, 6.4, 100, 260), dim)
        for s in (-1, 1):
            p.line([(x - 5.6, y + 2.5 * s), (x + 5.6, y + 2.5 * s)], dim)
        p.disc(x, y, 7, edge=white)
    elif name == 'solid':
        p.disc(x, y, 7, dim, white)
    elif name == 'material':
        p.disc(x, y, 7, white)
        for s in (-1, 1):                   # the two dark quarters, parted by a curved middle line
            p.d.polygon(p.xy(arc(x, y, 6 * s, 6 * s, 0, 90) + arc(x, y, 6 * s, 2, 90, 0)), back)
    elif name == 'rendered':
        p.disc(x, y, 7, edge=white)
        p.line(arc(x, y, 4.1, 4.1, 188, 258), white, 1.7)
        for a in (12, 34, 56, 78):
            p.line([(x + r * np.cos(np.radians(a)) + o, y + r * np.sin(np.radians(a)) + o) for r, o in ((6.2, 0), (6.2, -1.6))], white, 0.9)
    elif name == 'object':
        c, cd = (225, 150, 88, 255), (170, 118, 74, 255)
        p.box(x - 4, y - 4, x + 4, y + 4, c, 0.6)
        for sx in (-1, 1):
            for sy in (-1, 1):
                p.line([(x + 3.4 * sx, y + 6.4 * sy), (x + 6.4 * sx, y + 6.4 * sy), (x + 6.4 * sx, y + 3.4 * sy)], cd)
    elif name == 'view':
        for q in ([(-6.2, 3.4), (6.6, 3.4)], [(-5.2, -.6), (-.3, -.6)], [(-1.9, -2.6), (-3.9, 6.4)], [(3.9, 1.4), (4.9, 6.4)]):
            p.line([(x + u, y + v) for u, v in q], dim)
        p.disc(x + 3.6, y - 3.4, 3.5, white)
    elif name == 'down':
        p.line([(x - 2.7, y - 1.3), (x, y + 1.4), (x + 2.7, y - 1.3)], dim, 1.2)


def window(bike_name):
    """Main menu, header and text lines of the window, as one transparent picture from the top of the frame."""
    wide = W / UI
    p = Pen(W, TOP + 74 * UI, TOP)
    light, white = (230, 230, 230, 255), (255, 255, 255, 255)
    # main menu with the tabs; the view below it has round corners
    p.d.rectangle((0, 0, p.im.width, TOP * FINE + 8 * p.k), (22, 22, 22, 255))
    p.d.rectangle((0, 0, p.im.width, (TOP - 2 * UI) * FINE), (24, 24, 24, 255))
    x = 10
    for s in ('File', 'Edit', 'Render', 'Window', 'Help'):
        x += p.text(x, -15, s, light) + 13
    x += 20
    for s in ('Layout', 'Modeling', 'Sculpting', 'UV Editing'):
        w = font(11 * p.k).getlength(s) / p.k + 17
        if s == 'Layout':
            p.box(x, -26, x + w, -2, (48, 48, 48, 255), 5, corners=(True, True, False, False))
        p.text(x + w / 2, -15, s, white if s == 'Layout' else (152, 152, 152, 255), 'mm')
        x += w
    p.box(0, 0, wide, 90, (0, 0, 0, 0), 6)
    # header: type of editor, mode, menus
    p.box(0, 0, wide, 26, (48, 48, 48, 179), 6, corners=(True, True, False, False))
    dark, edge = (40, 40, 40, 255), (61, 61, 61, 255)
    p.box(6, 3, 42, 23, dark, 5, edge)
    icon(p, 'view', 17, 13, dark)
    icon(p, 'down', 34, 13, dark)
    p.box(48, 3, 160, 23, dark, 5, edge)
    icon(p, 'object', 59, 13, dark)
    p.text(71, 13, 'Object Mode', light)
    icon(p, 'down', 151, 13, dark)
    x = 172
    for s in ('View', 'Select', 'Add', 'Object'):
        x += p.text(x, 13, s, (217, 217, 217, 255)) + 13
    # kind of display: wire, solid, material preview (switched on), rendered
    x0, off, on = wide - 112, (84, 84, 84, 255), (71, 114, 179, 255)
    p.box(x0, 3, x0 + 94, 23, off, 5)
    p.box(x0 + 40, 3.5, x0 + 60, 22.5, on)
    p.box(x0, 3, x0 + 94, 23, None, 5, edge)
    for i, s in enumerate(('wire', 'solid', 'material', 'rendered')):
        icon(p, s, x0 + 10 + 20 * i, 13, on)
    icon(p, 'down', x0 + 87, 13, off)
    # text lines in the view, with a thin shadow
    for i, s in enumerate(('User Perspective', f'(1) Collection | {bike_name}')):
        p.text(24.5, 42.5 + 18 * i, s, (0, 0, 0, 120))
        p.text(24, 42 + 18 * i, s, white)
    return p.done()


@lru_cache(4)
def gizmo(axes):
    """The little axis cross; axes: for X, Y, Z how far it points right, up and to the viewer."""
    p = Pen(100 * UI, 100 * UI)
    ends = sorted((s * t, s * r, s * u, i, s) for i, (r, u, t) in enumerate(axes) for s in (1, -1))
    for t, r, u, i, s in ends:
        f = 0.775 + 0.225 * t               # what points away is mixed with the background
        c = tuple(round(v * f + GREY * (1 - f)) for v in AXES[i])
        x, y = 50 + 32 * r, 50 - 32 * u
        if s > 0:
            p.line([(50, 50), (x, y)], c + (255,), 2)
            p.disc(x, y, 8, c + (255,))
            p.text(x, y, 'XYZ'[i], (0, 0, 0, 255), 'mm')
        else:
            p.disc(x, y, 8, tuple(round(v * 0.3 + GREY * 0.7) for v in c) + (255,), c + (255,))
    return p.done()


def outline(mask):
    """Thin orange line around the selected bike."""
    m = mask.resize((W, H), Image.LANCZOS)
    wide = m.filter(ImageFilter.MaxFilter(7)).filter(ImageFilter.GaussianBlur(0.7))
    line = np.clip(np.asarray(wide, np.int16) - np.asarray(m), 0, 255).astype(np.uint8)
    im = Image.new('RGBA', (W, H), (255, 160, 40, 0))
    im.putalpha(Image.fromarray(line))
    return im


def question(text):
    """White bold text in a black rounded box. Lines too long for the picture get smaller letters."""
    lines = text.split('|')

    def widest(size):
        return max(font(size * FINE, bold=True).getlength(s) for s in lines) / FINE
    size = 76 * min(1, 880 / widest(76))
    step = 1.21 * size
    im = Image.new('RGBA', (round(widest(size) + 92) * FINE, round(step * len(lines) + 52) * FINE), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, im.width - 1, im.height - 1), 34 * FINE, (10, 10, 11, 255))
    for i, s in enumerate(lines):
        d.text((im.width / 2, (26 + step * (i + 0.5)) * FINE), s, (255, 255, 255, 255), font(size * FINE, bold=True), 'mm')
    return im.reduce(FINE)


# -------------------------------------------------------------------------------- film look of the clip
EDGE = 2                                    # the clip is read with this many more pixels on each side, for the colour fringes
LIGHT = (np.arange(65536, dtype=np.float32) / 65535) ** 2.2          # 16 bit display value -> light


def _display():
    """Square root of light (0..2 in 16 bit) -> display value 0..255. Soft shoulder instead of hard clipping."""
    v = (np.arange(65536, dtype=np.float32) / 32767) ** 2
    v = np.where(v > 0.92, 0.92 + 0.08 * (1 - np.exp(-(v - 0.92) / 0.08)), v)
    return (255 * v ** (1 / 2.2)).astype(np.float32)


DISPLAY = _display()
_y, _x = np.ogrid[-1:1:H * 1j, -W / H:W / H:W * 1j]
VIGNETTE = np.repeat((1 - 0.09 * ((_x ** 2 + _y ** 2) / 1.32) ** 1.4)[..., None], 3, 2).astype(np.float32)
GRAIN = np.random.default_rng(3).normal(size=(H + 256, W + 256)).astype(np.float32)
GRAIN = GRAIN + 0.6 * (np.roll(GRAIN, 1, 0) + np.roll(GRAIN, 1, 1))
GRAIN /= GRAIN.std()
# grain in steps of 255 for every display value: most in the middle tones, little in the snow
AMOUNT = (0.6 + 1.4 * np.clip(1 - np.abs(DISPLAY / 255 - 0.42) / 0.62, 0, 1)).astype(np.float32)


def blur(a, r):
    """Gaussian blur of a small grey picture through the frequency domain, edges repeat."""
    p = int(r * 3) + 1
    b = np.pad(a, p, 'edge')
    fy, fx = np.fft.fftfreq(b.shape[0])[:, None], np.fft.rfftfreq(b.shape[1])[None]
    return np.fft.irfft2(np.fft.rfft2(b) * np.exp(-2 * (np.pi * r) ** 2 * (fx ** 2 + fy ** 2)), b.shape)[p:-p, p:-p]


def fit(a, box=None):
    """One colour channel, or the part of it inside box, scaled to the full frame."""
    return np.asarray(Image.fromarray(a).resize((W, H), Image.BICUBIC, box))


def film(a, i, t):
    """One finished frame. a: picture from clip_frames, i: picks the grain, t: seconds since the cut."""
    src = LIGHT[a]
    light = src[EDGE:-EDGE, EDGE:-EDGE].copy()
    # slight colour fringes: towards the corners red lies half a pixel further in, blue further out
    for c, d in ((0, 0.5), (2, -0.5)):
        light[..., c] = fit(src[..., c], (EDGE - d * W / H, EDGE - d, EDGE + W + d * W / H, EDGE + H + d))
    light *= 2 ** (0.16 * np.exp(-t / 0.19))                         # like a phone that adapts to the bright snow
    # bloom: a part of the brightest light moves to its surroundings; none is added, so nothing gets milky
    hot = np.clip(light.reshape(H // 8, 8, W, 3).mean(1).reshape(H // 8, W // 8, 24).mean(2) - 0.70, 0, None)
    light += fit((0.12 * blur(hot, 2.2) + 0.10 * blur(hot, 9.0) - 0.22 * hot).astype(np.float32))[..., None]
    light *= VIGNETTE
    step = (np.sqrt(np.clip(light, 0, 3.9, light), light) * 32767).astype(np.uint16)
    y, x = np.random.default_rng(i).integers(0, 256, 2)
    out = DISPLAY[step]
    out += (GRAIN[y:y + H, x:x + W] * AMOUNT[step[..., 1]])[..., None]
    return (np.clip(out, 0, 255, out) + 0.5).astype(np.uint8)


def plain(a, i):
    """16 bit to 8 bit without the film look, with a little noise so that smooth skies show no steps."""
    a = a[EDGE:-EDGE, EDGE:-EDGE]
    return ((np.minimum(a, 65279) + np.random.default_rng(i).integers(0, 256, a.shape, np.uint16)) >> 8).astype(np.uint8)


# ------------------------------------------------------------------------------------------- the clip
def probe(path):
    """Frame rate, length in seconds, colour matrix, and how much later than the sound the picture starts."""
    r = subprocess.run(['ffprobe', '-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], stdout=subprocess.PIPE)
    info = json.loads(r.stdout)
    v = next((s for s in info.get('streams', []) if s['codec_type'] == 'video'), None)
    if not v:
        sys.exit(f'{path} is not a video that can be read')
    rate = mean = Fraction(v['avg_frame_rate'])
    for r in (Fraction(v['r_frame_rate']), mean):                    # the usual rate next to the mean, or to the time grid
        near = min(RATES, key=lambda x: abs(x - r))
        if abs(near / r - 1) < 0.005:
            rate = near
    return {'rate': rate, 'seconds': float(v.get('duration') or info['format']['duration']),
            'matrix': 'auto' if v.get('color_space', 'unknown') != 'unknown' else 'bt709',
            'late': float(v.get('start_time', 0)) - float(info['format'].get('start_time', 0))}


def clip_frames(path, info, first, count):
    """Yields frames of the clip, cut to 9:16 and enlarged, as display values in 16 bit, with EDGE around them."""
    w, h = W + 2 * EDGE, H + 2 * EDGE
    # the sharpening looks at each pixel's neighbours and holds back at hard edges, so it draws no bright lines there
    vf = (f"setpts=PTS-STARTPTS,fps={info['rate']},trim=start_frame={first},setpts=PTS-STARTPTS,crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',"
          "format=yuv420p10le,cas=0.4:planes=1,"
          f"scale={w}:{h}:flags=lanczos+accurate_rnd+full_chroma_int:in_color_matrix={info['matrix']}")
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-i', path, '-an', '-vf', vf, '-frames:v', str(count), '-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-'],
                         stdout=subprocess.PIPE)
    frame = None
    for _ in range(count):
        b = p.stdout.read(w * h * 6)
        if len(b) == w * h * 6:
            frame = np.frombuffer(b, '<u2').reshape(h, w, 3)
        if frame is None:
            sys.exit(f'{path} gave no pictures')
        yield frame                                                  # a clip that ends a frame early keeps its last one
    p.stdout.close()
    p.wait()


# ------------------------------------------------------------------------------------------- the reel
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--opening', required=True, help='folder with i0001.png, m0001.png, a0001.json ... and info.json')
    ap.add_argument('--clip', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--text', default='How Realistic Is This?', help='"|" starts a new line, "" for no text')
    ap.add_argument('--bike-name', default='Motorcycle', help='name of the object shown in the window')
    ap.add_argument('--selected', action='store_true', help='orange line around the bike, as if it was clicked')
    ap.add_argument('--sound', choices=('mix', 'music', 'clip', 'none'), default='mix')
    ap.add_argument('--clip-start', type=float, default=0.0)
    ap.add_argument('--clip-seconds', type=float, default=10.0)
    ap.add_argument('--no-grade', action='store_true', help='clip without film look')
    ap.add_argument('--stills', nargs='+', type=int, help='only write these frames of the finished reel (1 is the first) as PNG next to --out')
    a = ap.parse_args()

    clip = probe(a.clip)
    rate = clip['rate']
    first = round(a.clip_start * rate)
    before = round(CUT * rate)
    after = min(round(a.clip_seconds * rate), round(clip['seconds'] * rate) - first)
    if after < 1:
        sys.exit('--clip-start lies behind the end of the clip')
    total = before + after
    print(f'{W} x {H}, {float(rate):.3f} frames a second, {before} + {after} frames, {float(total / rate):.3f} s')

    info = json.load(open(os.path.join(a.opening, 'info.json')))
    fps, count = Fraction(info['fps']), info['frames']               # the folder may hold more pictures, from an earlier longer run
    overlay = window(a.bike_name)
    box = question(a.text) if a.text.strip('| ') else None
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)

    @lru_cache(4)
    def opening_frame(k):
        def path(s):
            return os.path.join(a.opening, s.format(k))
        im = Image.open(path('i{:04d}.png')).convert('RGBA')
        if im.size != (W, H):
            im = im.resize((W, H), Image.LANCZOS)
        if a.selected:
            im.alpha_composite(outline(Image.open(path('m{:04d}.png')).split()[-1]))
        im.alpha_composite(overlay)
        g = gizmo(tuple(map(tuple, json.load(open(path('a{:04d}.json'))))))
        im.alpha_composite(g, (round(W - 110 * UI), round(TOP + 26 * UI)))
        if box:
            im.alpha_composite(box, ((W - box.width) // 2, 420))
        return np.asarray(im.convert('RGB'))

    def work(i, picture):
        """Frame i of the reel (from 0); picture: the clip's frame, None for the opening."""
        if picture is None:
            return opening_frame(min(int(i / rate * fps + Fraction(1, 1000)), count - 1) + 1)
        return plain(picture, i) if a.no_grade else film(picture, i, float((i - before) / rate))

    def jobs(last):
        """Frame numbers from 0 up to last, each with the picture of the clip that belongs to it."""
        for i in range(min(before, last)):
            yield i, None
        if last > before:
            yield from enumerate(clip_frames(a.clip, clip, first, last - before), before)

    if a.stills:
        for i, picture in jobs(min(max(a.stills), total)):
            if i + 1 in a.stills:
                name = f'{os.path.splitext(a.out)[0]}_{i + 1:04d}.png'
                Image.fromarray(work(i, picture)).save(name)
                print('wrote', name)
        return

    with tempfile.TemporaryDirectory() as tmp:
        cmd = ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(rate), '-i', '-']
        if a.sound != 'none':
            wav = os.path.join(tmp, 'sound.wav')
            sound.write(wav, sound.make(a.sound, float(before / rate), float(total / rate), a.clip, float(first / rate) + clip['late']))
            # pns would replace the noise of the hit by other noise, with peaks far above the limit
            cmd += ['-i', wav, '-c:a', 'aac', '-b:a', '320k', '-aac_pns', '0']
        cmd += ['-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium',
                '-crf', '17', '-profile:v', 'high', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
                '-movflags', '+faststart', a.out]
        enc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
        with ThreadPoolExecutor(3) as pool:
            waiting = []
            for job in jobs(total):
                waiting.append(pool.submit(work, *job))
                if len(waiting) > 6:
                    enc.stdin.write(waiting.pop(0).result())
            for w in waiting:
                enc.stdin.write(w.result())
        enc.stdin.close()
        if enc.wait():
            sys.exit('ffmpeg could not write the video')
    print('wrote', a.out, f'{os.path.getsize(a.out) / 1e6:.1f} MB')


if __name__ == '__main__':
    main()
