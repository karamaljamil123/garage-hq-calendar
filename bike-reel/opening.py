"""Turns one photo of a motorcycle into the first two seconds of the reel: the bike on the grey
floor grid of a 3D program.

    pip install numpy pillow scipy onnxruntime          (and pillow-heif for HEIC photos)
    python opening.py --photo bike.jpg --out opening/

The photo must show the bike from its front right, with the front wheel towards the right edge.
If the front wheel is on the left, add --flip. All numbers you give (--contacts, --mask) belong
to the photo as it is, before the flip.

There is no 3D model. The bike is cut out of the photo, the camera that took the photo is worked
out from the two points where the tyres touch the ground, and a floor grid is drawn through that
same camera. Written to --out: iNNNN.png pictures, mNNNN.png bike masks, aNNNN.json directions
of the X, Y, Z axes on the screen, and info.json. Cutting out needs about 7 GB of free memory.
"""
import argparse
import json
import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO

import numpy as np
from PIL import Image, ImageCms, ImageOps, UnidentifiedImageError
from scipy import ndimage as ndi

THREADS = 3
MODEL = os.path.expanduser('~/.cache/bike-reel/birefnet_lite.onnx')
MODEL_URL = ('https://github.com/danielgatis/rembg/releases/download/v0.0.0/'
             'BiRefNet-general-bb_swin_v1_tiny-epoch_232.onnx')
MAX_SIDE = 4000                   # bigger photos are reduced to this, more would not be visible
WHEELBASE = 1.45                  # metres between the two contact points
FILL = 0.905                      # width of the bike in the last picture, as part of the picture width
PUSH = 0.025                      # the camera comes closer by this part of its distance
GREY, MINOR, MAJOR = 61, 75, 88   # background, lines every 10 cm, lines every metre (sRGB)
AXIS_X, AXIS_Y = (150, 60, 66), (100, 138, 40)


# ------------------------------------------------------------------------------- photo and cut-out
def load(path):
    """Photo as upright sRGB picture, its own transparency (or None), original size, lens in mm."""
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except ImportError:
        pass
    Image.MAX_IMAGE_PIXELS = 300_000_000
    try:
        im = Image.open(path)
    except FileNotFoundError:
        sys.exit(f'There is no file {path}.')
    except UnidentifiedImageError:
        with open(path, 'rb') as f:
            heic = f.read(12)[4:8] == b'ftyp'
        sys.exit('This is a HEIC photo: run "pip install pillow-heif", or save it as JPG and try again.' if heic
                 else f'{path} is not a picture that can be read.')
    size = im.size
    im.draft('RGB', [v * MAX_SIDE // max(size) for v in size])   # JPG only: decodes big photos at half size, much faster
    exif = im.getexif()
    lens = float(exif.get_ifd(0x8769).get(0xA405) or 0)  # focal length as for 35 mm film
    if exif.get(0x0112, 1) >= 5:                        # picture is stored lying on its side
        size = size[::-1]
    icc = im.info.get('icc_profile')
    im = ImageOps.exif_transpose(im)
    im = im.convert('RGBA' if 'A' in im.getbands() or 'transparency' in im.info else 'RGB')
    im.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    alpha = None
    if im.mode == 'RGBA':
        a = np.asarray(im.getchannel('A'), np.float32) / 255
        alpha = a if a.min() < 0.5 else None
        im = im.convert('RGB')
    if icc:                                             # phones save wide colours, the reel is sRGB
        try:
            im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(BytesIO(icc)), ImageCms.createProfile('sRGB'))
        except ImageCms.PyCMSError:
            pass
    return im, alpha, size, lens


def resize(a, size, how=Image.BICUBIC, box=None):
    """Float picture (h x w, or h x w x n), or only the box in it, to another size (w, h)."""
    if a.ndim == 3:
        return np.stack([resize(a[..., k], size, how, box) for k in range(a.shape[2])], -1)
    return np.asarray(Image.fromarray(a.astype(np.float32)).resize(size, how, box))


def get_model(path):
    if not path.endswith('.onnx'):                      # a folder was given
        path = os.path.join(path, os.path.basename(MODEL))
    if not os.path.exists(path):
        print('fetching the cut-out model (224 MB, only once) ...', flush=True)
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        try:
            urllib.request.urlretrieve(MODEL_URL, path + '.part')
        except OSError as e:
            sys.exit(f'The cut-out model could not be fetched ({e}). Get {MODEL_URL} by hand and save it as {path}.')
        os.replace(path + '.part', path)                # the file exists only once it is complete
    return path


def network(path):
    """The cut-out model as a function: picture -> how much every part of it belongs to the bike, 1024 x 1024, 0..1."""
    import onnxruntime as ort
    opt = ort.SessionOptions()
    opt.intra_op_num_threads = THREADS
    opt.enable_cpu_mem_arena = False                    # 7 GB at the peak instead of 12, only a little slower
    net = ort.InferenceSession(get_model(path), opt, providers=['CPUExecutionProvider'])

    def look(im):
        a = np.asarray(im.resize((1024, 1024), Image.LANCZOS), np.float32) / 255
        a = (a - np.float32([.485, .456, .406])) / np.float32([.229, .224, .225])
        return 1 / (1 + np.exp(-net.run(None, {net.get_inputs()[0].name: a.transpose(2, 0, 1)[None]})[-1][0, 0]))
    return look


def box(m):
    """Left, top, right, bottom of everything that is more bike than not."""
    ys, xs = np.where(m > 0.5)
    if len(xs) < 100:
        sys.exit('No motorcycle was found in the photo. Try another photo or give a cut-out with --mask.')
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def main_part(m):
    """Removes everything that is not the biggest connected part or very close to it."""
    lab, n = ndi.label(m > 0.5, np.ones((3, 3)))
    if n == 0:
        box(m)                                          # stops with a message
    sizes = ndi.sum_labels(np.ones_like(lab), lab, range(1, n + 1))
    big = lab == 1 + int(np.argmax(sizes))
    x0, _, x1, _ = box(big)
    dist = ndi.distance_transform_edt(~big)
    close = ndi.minimum(dist, lab, range(1, n + 1)) < 0.02 * (x1 - x0)
    keep = np.isin(lab, 1 + np.flatnonzero(close))
    return m * (ndi.distance_transform_edt(~keep) < 0.006 * (x1 - x0) + 1)


def cut_out(im, alpha, model, width, old):
    """Cuts the bike out of the photo.

    alpha: a finished cut-out (or None), width: of the bike in the finished picture, old: the photo still shows
    its background. Returns colours and mask of the part of the photo with the bike, where this part lies in the
    photo (left, top) and how much it was enlarged. It has up to 1.3 times the finished size, so big photos cost
    no extra time.
    """
    look = network(model) if alpha is None else None
    whole = look(im) if look else alpha
    small = [round(v * min(1, 1024 / max(im.size))) for v in im.size]                      # enough to find the bike
    m = main_part(resize(whole, small).clip(0, 1))
    k = im.width / small[0]
    x0, y0, x1, y1 = (v * k for v in box(m))
    e = 0.12 * (x1 - x0)
    b = max(0, x0 - e), max(0, y0 - e), min(im.width, x1 + e), min(im.height, y1 + e)
    r = min(max((x1 - x0) / width, 1), 1.3)
    s = r * width / (x1 - x0)
    size = round(s * (b[2] - b[0])), round(s * (b[3] - b[1]))
    part = im.resize(size, Image.LANCZOS, b)

    def in_part(q):                                     # the same part of a mask of the whole photo
        kx, ky = q.shape[1] / im.width, q.shape[0] / im.height
        return resize(q, size, box=(b[0] * kx, b[1] * ky, b[2] * kx, b[3] * ky)).clip(0, 1)
    near = in_part(ndi.distance_transform_edt(m < 0.05) < 0.02 * (x1 - x0) / k + 1)
    m = in_part(whole)
    if look:
        # look again at the bike only, for finer edges; nothing may appear far from what the first look found
        fine = resize(look(part), size).clip(0, 1) * near
        # parts that are hard to tell from the background, such as a tail light, may be missing in one of the two looks:
        # whole parts on the outside that only the first one found are kept, gaps inside the bike are left to the second
        lost = (m > 0.5) & ~ndi.binary_fill_holes(fine > 0.5)
        core = ndi.distance_transform_edt(lost) > 0.006 * r * width
        m = np.maximum(fine, m * (ndi.distance_transform_edt(~core) < 0.009 * r * width))
    m = main_part(m)
    rgb, m = clean_edge(np.asarray(part, np.float32) / 255, m, r, 1 + 0.75 * max(1, s), old)
    return rgb, m, np.array(b[:2]), s


def clean_edge(rgb, seen, r, reach, old):
    """Takes the old background out of edges, thin parts and small gaps. Returns better colours and a better mask.

    seen: answer of the model, 0..1. It knows where a part is, but not to the pixel, and where it is not quite certain
    there often is a bit of background. So these pixels, and all close to the edge, are compared with the bike and
    with the background next to them: what looks like background becomes see-through. Then the pixels at the new edge
    get the colour of the bike beside them. Without an old background only this last step is needed.
    r: pixels per pixel of the finished picture, reach: how many pixels deep the old background shines into the bike.
    """
    blur, grow, block = ndi.gaussian_filter, ndi.binary_dilation, np.ones((3, 3))
    wide = grow(ndi.binary_erosion(seen > 0.5, block, 4), block, 7)                         # all but spokes and the like

    def mean(w, s):
        return blur(rgb * w[..., None], (s, s, 0)) / blur(w, s)[..., None]

    def bike(m):                                        # how deep inside the bike, 0..1, and the colour of the bike around here
        deep = np.clip((ndi.distance_transform_edt(m > 0.5).astype(np.float32) - 1) / reach, 0, 1)
        fore = mean(m ** 3 * (deep ** 2 + 0.02) * weight + 1e-9, 2.2 * r)
        thin = grow((m > 0.5) & ~wide, block, 4)        # a spoke has its own colour, not that of the rim beside it
        fore[thin] = mean(m ** 3 * weight * thin + 1e-9, 2.2 * r)[thin]
        return deep, fore
    m = np.clip((seen - 0.2) / 0.6, 0, 1)
    weight = 1
    if old:
        w = np.clip(1 - 3 * blur(m, r), 0, 1) ** 2 + 1e-6                                   # background, without the blurred edge
        w /= 1 + (((rgb - mean(w, 4 * r)) ** 2).sum(-1) / 0.01) ** 2                        # and without spokes the model missed
        back = mean(w, 4 * r)
        busy = (blur((rgb ** 2).sum(-1) * w, 4 * r) / blur(w, 4 * r) - (back ** 2).sum(-1)).clip(0)
        m = np.maximum(m, spokes(seen, wide, ((rgb - back) ** 2).sum(-1), busy, r))
        near = tuple(ndi.distance_transform_edt(w < 0.05, return_distances=False, return_indices=True))
        back, busy = back[near], busy[near]             # inside the bike: of the background closest to it
        dist = ((rgb - back) ** 2).sum(-1)
        weight = dist ** 2 + 1e-4                       # thin parts: the pixels least like the background count
        deep, fore = bike(m)
        far = ((fore - back) ** 2).sum(-1)
        like = np.clip((np.sqrt(blur(dist, 0.5 * r) / (far + 1e-4)) - 0.2) / 0.6, 0, 1)     # 0: background, 1: bike
        sure = np.minimum(deep, np.clip((seen - 0.98) / 0.018, 0, 1))
        m *= 1 - (1 - sure) * far / (far + 0.03 + 5 * busy) * (1 - like)                    # no verdict if both are alike
    deep, fore = bike(m)
    return fore + deep[..., None] * (rgb - fore), m


def spokes(seen, wide, dist, busy, r):
    """Finds thin straight lines that the model saw only in parts, such as the spokes of a wheel.

    wide: the wide parts of the bike, dist: difference to the background, busy: unrest of the background. A spoke lies
    inside the outline of the bike, not right beside a wide part, and differs clearly from the background. The same is
    true for a joint in the floor behind the wheel, but at a spoke the model has at least a faint hint.
    """
    gy, gx = np.gradient(np.sqrt(dist) * ~wide)
    xx, yy, xy = (ndi.gaussian_filter(v, 5 * r) for v in (gx * gx, gy * gy, gx * gy))
    straight = np.hypot(xx - yy, 2 * xy) > 0.6 * (xx + yy)                                  # only one direction around here
    missed = ndi.binary_fill_holes(seen > 0.5) & (seen < 0.5) & ~wide & straight & (dist > 0.01 + 12 * busy)
    block = np.ones((3, 3))
    lab, n = ndi.label(missed, block)
    hint = ndi.mean(ndi.maximum_filter(seen, 3), lab, range(n + 1))
    return ndi.binary_dilation(missed & (hint[lab] > 0.14), block)


# ------------------------------------------------------------------------- contact points, camera
def find_contacts(m):
    """Where the tyres touch the ground: rear and front point in pixels.

    A line laid against the bike from below touches it at both tyres, and for round wheels these are
    exactly the contact points, also when the line is steep. Everything narrower than a wheel, such as a stand,
    is removed first.
    """
    x0, _, x1, _ = box(m)
    w = x1 - x0
    solid = ndi.binary_fill_holes(m > 0.5)
    deep = ndi.distance_transform_edt(solid)
    for r in (0.056 * w, 0.024 * w):                    # the second only if a gap in a tyre made its wheel disappear
        wide = ndi.distance_transform_edt(deep <= r) <= r
        xs = np.flatnonzero(wide.any(0))
        low = wide.shape[0] - np.argmax(wide[::-1, xs], 0).astype(float)
        pos = (xs - x0) / w
        use = (pos < 0.45) | (pos > 0.55)
        xs, low = xs[use] + 0.5, low[use]
        hull = []                                       # lower convex hull, left to right
        for x, y in zip(xs, low):
            while len(hull) > 1 and (y - hull[-1][1]) * (hull[-1][0] - hull[-2][0]) >= (x - hull[-1][0]) * (hull[-1][1] - hull[-2][1]):
                hull.pop()
            hull.append((x, y))
        if len(hull) < 2:
            continue
        k = np.argmax(np.diff([x for x, _ in hull]))    # the longest side spans from tyre to tyre
        (xa, ya), (xb, yb) = hull[k], hull[k + 1]
        slope = (yb - ya) / (xb - xa)
        touch = ya + slope * (xs - xa) - low < 0.003 * w
        c = [xs[touch & (abs(xs - x) < 0.06 * w)].mean() for x in (xa, xb)]
        c = np.array([(x, ya + slope * (x - xa)) for x in c])
        ys, xs = np.nonzero(solid)
        under = np.mean(ys > ya + slope * (xs - xa) + 0.01 * w)                            # part of the bike under the line
        if c[1, 0] - c[0, 0] > 0.25 * w and under < 0.015:
            # the lowest edge we see is the near side of the round tyre, the contact itself lies a little higher
            return c - [0, 0.005 * np.hypot(*(c[1] - c[0]))]
    sys.exit('The tyres could not be found in the cut-out. Give the points where they touch the ground with --contacts.')


class Camera:
    """A camera without roll. World: X along the bike, Y to its left, Z up, metres, origin between the tyres."""

    def __init__(self, f, cx, cy, tilt, turn, pos):
        self.f, self.cx, self.cy, self.tilt, self.turn, self.pos = f, cx, cy, tilt, turn, np.array(pos, float)
        s, c, st, ct = np.sin(turn), np.cos(turn), np.sin(tilt), np.cos(tilt)
        self.right = np.array([c, s, 0])
        self.down = np.array([st * s, -st * c, -ct])
        self.ahead = np.array([-ct * s, ct * c, -st])

    def matrix(self):
        """World point (X, Y, Z, 1) -> pixel."""
        r = np.stack([self.right, self.down, self.ahead])
        k = np.array([[self.f, 0, self.cx], [0, self.f, self.cy], [0, 0, 1]])
        return k @ np.hstack([r, -(r @ self.pos)[:, None]])

    def pixel(self, p):
        q = self.matrix() @ np.append(p, 1)
        return q[:2] / q[2]

    def place(self, scale, dx, dy):
        """The same view in an enlarged and shifted picture."""
        return Camera(self.f * scale, self.cx * scale + dx, self.cy * scale + dy, self.tilt, self.turn, self.pos)

    def back(self, part):
        """The same camera, further away from the bike by this part of its distance."""
        aim = np.array([0, 0, 0.55])
        return Camera(self.f, self.cx, self.cy, self.tilt, self.turn, aim + (self.pos - aim) * (1 + part))

    def axes(self):
        """For X, Y, Z: how far it points right, up and towards the viewer."""
        return np.stack([self.right, -self.down, -self.ahead], 1).tolist()


def solve_camera(c, top, f, cx, cy, h):
    """The camera that puts the two contact points c where they are in the picture.

    top: highest point of the bike, f: focal length, cx, cy: middle and h: height of the whole photo, all in pixels
    of the same picture. Two points fix everything but one value. So all tilts are tried, and the one wins that
    gives the most ordinary camera height (1.35 m) and bike height (1.18 m). The middle of the photo may be moved
    a little as well, because the photo may have been cropped.
    """
    p = np.radians(np.arange(0.5, 60, 0.1))[:, None]
    shift = np.linspace(-0.4, 0.4, 161)[None] * h
    sp, cp = np.sin(p), np.cos(p)

    def ray(x, y):                                      # right, ahead, up of the view ray, in a level frame
        v = (y - cy - shift) / f
        return (x - cx) / f, cp - v * sp, -sp - v * cp
    with np.errstate(all='ignore'):
        g = [(x / -u, a / -u) for x, a, u in (ray(*c[0]), ray(*c[1]))]       # ground points for a camera 1 m high
        dx, da = g[1][0] - g[0][0], g[1][1] - g[0][1]
        high = WHEELBASE / np.hypot(dx, da)
        turn = np.arctan2(-da, dx)
        _, a, u = ray(*top)
        tall = high + u / a * (high * (g[0][1] + g[1][1]) / 2 - 0.3 * np.sin(turn))   # screen and mirrors sit near the front
        ok = (ray(*c[0])[2] < -0.01) & (ray(*c[1])[2] < -0.01) & (high > 0.25) & (high < 2.2) & (abs(turn) < 1.25)
        cost = ((high - 1.35) / 0.30) ** 2 + ((tall - 1.18) / 0.11) ** 2 + (shift / (0.03 * h)) ** 2
    cost = np.where(ok & np.isfinite(cost), cost, np.inf)
    i, j = np.unravel_index(np.argmin(cost), cost.shape)
    if np.isfinite(cost[i, j]):
        hi, t = high[i, j], turn[i, j]
        mx, ma = [hi * (g[0][k] + g[1][k])[i, j] / 2 for k in (0, 1)]         # middle of the bike seen from the camera
        pos = (-mx * np.cos(t) + ma * np.sin(t), -mx * np.sin(t) - ma * np.cos(t), hi)
        return Camera(f, cx, cy + shift[0, j], p[i, 0], t, pos), True
    # nothing believable: an ordinary camera, moved and scaled so that the tyres are about right
    t = np.radians(30)
    cam = Camera(1, 0, 0, np.radians(12), t, (3.6 * np.sin(t), -3.6 * np.cos(t), 1.3))
    a, b = cam.pixel((-WHEELBASE / 2, 0, 0)), cam.pixel((WHEELBASE / 2, 0, 0))
    s = max(c[1][0] - c[0][0], 1) / (b[0] - a[0])
    return cam.place(s, *(c.mean(0) - s * (a + b) / 2)), False


# ----------------------------------------------------------------------------------------- drawing
def floor(cam, w, h):
    """Empty viewport with the floor grid, h x w x 3, values 0..255.

    Every pixel knows how many pixels it is away from the next line, so the lines are smooth and have the
    same width everywhere without drawing the picture bigger first.
    """
    out = np.full((h, w, 3), GREY, np.float32)
    k = w / 1080
    sp, cp, st, ct, f, cx, cy, ox, oy, high = map(float, (np.sin(cam.tilt), np.cos(cam.tilt), np.sin(cam.turn),
                                                          np.cos(cam.turn), cam.f, cam.cx, cam.cy, *cam.pos))
    top = max(0, int(np.ceil(cy - f * sp / cp)) + 2)                          # first row under the horizon
    v = ((np.arange(top, h, dtype=np.float32) + 0.5 - cy) / f)[:, None]
    u = ((np.arange(w, dtype=np.float32) + 0.5 - cx) / f)[None]
    z = high / (v * cp + sp)                                                  # depth of the floor in this row
    dz = -z * z * cp / high
    ahead, d_ahead = z * (cp - v * sp), dz * (cp - v * sp) - z * sp
    near = (1 - high / (z * np.sqrt(1 + u * u + v * v))) ** 2
    near = 1 - near * near                                                    # lines fade at a flat angle

    def line(d, width):
        s = np.clip((width * k / 2 + 0.6 - d) / 1.2, 0, 1)
        return s * s * (3 - 2 * s)
    fine, strong, axes = 0, 0, []
    for a, b, c in ((ct, -st, ox), (st, ct, oy)):                             # X, then Y on the floor
        pos = a * z * u + (b * ahead + c)
        px = f / np.sqrt((a * z) ** 2 + (a * dz * u + b * d_ahead) ** 2)      # pixels per metre, across the line
        q = pos * 10                                                          # lines that come too close are left out
        fine = np.maximum(fine, line(abs(q - np.rint(q)) * 0.1 * px, 1.5) * np.clip((px * 0.1 / k - 5) / 17, 0, 1))
        strong = np.maximum(strong, line(abs(pos - np.rint(pos)) * px, 1.5) * np.clip((px / k - 3) / 9, 0, 1))
        axes.append(line(abs(pos) * px, 2.0))
    g = GREY + near * (MINOR - GREY) * fine
    g += (GREY + near * (MAJOR - GREY) - g) * strong
    out[top:] = g[..., None]
    for cover, colour in zip(axes, (AXIS_Y, AXIS_X)):                         # the Y axis is where X is 0
        y, x = np.nonzero(cover)
        out[y + top, x] += (np.float32(colour) - out[y + top, x]) * (cover * near)[y, x, None]
    return out


def smooth(a, r):
    """Mean over a (2r + 1) square, for h x w or h x w x n."""
    return ndi.uniform_filter(a, (2 * r + 1, 2 * r + 1) + (0,) * (a.ndim - 2), mode='nearest')


def viewport_look(rgb, m, near_floor, sharpen):
    """Clean, a little more contrast, soft light from above. near_floor: 1 where a tyre touches the floor, 0 above."""
    k = rgb.shape[1] / 1100
    # take out noise, keep edges
    mean = smooth(rgb, 2)
    var = smooth(rgb * rgb, 2) - mean * mean
    a = var / (var + 0.022 ** 2)
    c = smooth(a, 2) * rgb + smooth(mean * (1 - a), 2)
    c += sharpen * (c - ndi.gaussian_filter(c, (1.3 * k, 1.3 * k, 0)))
    # the black rubber down there still shows the colour and light of the old floor, bright spots the most
    lum = c @ np.float32([.3, .59, .11])
    dark = np.clip((0.5 - ndi.gaussian_filter(lum * m, 6 * k) / (ndi.gaussian_filter(m, 6 * k) + 1e-3)) / 0.15, 0, 1)
    low, lum = (near_floor * dark)[..., None], lum[..., None]
    c = (c + 0.8 * low * (lum - c)) / (1 + 2.5 * low * lum)
    c = np.clip(c, 0, 1)
    c += 0.16 * (c * c * (3 - 2 * c) - c)
    # light edge: pixels that have nothing above them
    above = ndi.shift(ndi.gaussian_filter(m, 5 * k), (9 * k, 0), order=1)
    edge = np.clip(1 - above * 1.15, 0, 1) * m
    lum = c.mean(-1)
    c += (edge * (0.05 + 0.3 * lum) * (1 - lum))[..., None]                            # bright parts stay as they are
    return np.clip(c, 0, 1)


# -------------------------------------------------------------------------------------------- main
def points(text):
    return np.array([float(v) for v in text.split(',')]).reshape(2, 2)


def size(text):
    w, h = map(int, text.split('x'))
    return w, h


def main():
    ap = argparse.ArgumentParser(description='Motorcycle photo -> grey 3D viewport pictures')
    ap.add_argument('--photo', required=True)
    ap.add_argument('--out', default='opening')
    ap.add_argument('--mask', help='your own cut-out: a transparent PNG, or a picture that is white where the bike is')
    ap.add_argument('--flip', action='store_true', help='mirror the photo, for a front wheel on the left side')
    ap.add_argument('--contacts', type=points, help='x1,y1,x2,y2: where the rear and the front tyre touch the ground, in photo pixels')
    ap.add_argument('--lens', type=float, help='lens of the photo in mm as for 35 mm film (default: from the photo file, or 50)')
    ap.add_argument('--model', default=MODEL, help='folder or file of the cut-out model')
    ap.add_argument('--seconds', type=float, default=2)
    ap.add_argument('--fps', type=int, default=24)
    ap.add_argument('--size', type=size, default='1080x1920')
    a = ap.parse_args()
    W, H = a.size
    t0 = time.time()

    im, alpha, full, lens = load(a.photo)
    lens = a.lens or lens or 50
    old = alpha is None                                 # else the photo is a cut-out already
    if a.mask:
        cut, alpha, _, _ = load(a.mask)
        if alpha is None:
            alpha = np.asarray(cut.convert('L'), np.float32) / 255
        if abs(cut.width / cut.height / (im.width / im.height) - 1) > 0.02:
            sys.exit('The cut-out given with --mask must show the same part of the picture as the photo. '
                     'A cut-out on its own can be given with --photo.')
        alpha = resize(alpha, im.size)
    if a.flip:
        im = ImageOps.mirror(im)
        alpha = None if alpha is None else alpha[:, ::-1]
    rgb, m, corner, grow = cut_out(im, alpha, a.model, FILL * W, old)
    print(f'bike cut out after {time.time() - t0:.0f} s', flush=True)

    def turn_back(c):                                   # mirrored photo <-> photo as it is
        return np.array([[im.width - x if a.flip else x, y] for x, y in c])
    per = im.width / full[0]
    if a.contacts is not None:
        c = (turn_back(a.contacts * per) - corner) * grow
        if c[0, 0] >= c[1, 0]:
            sys.exit('The front tyre must be to the right of the rear tyre. Check --contacts, or add --flip.')
    else:
        c = find_contacts(m)
    in_photo = (turn_back(c / grow + corner) / per).round(1).tolist()
    x0, y0, x1, y1 = box(m)
    top = np.flatnonzero(m[y0] > 0.5).mean(), y0
    cam, solved = solve_camera(c, top, lens / 36 * max(im.size) * grow, *(np.array(im.size) / 2 - corner) * grow, im.height * grow)
    print(f'rear and front tyre touch the ground at {in_photo}, camera {cam.pos[2]:.2f} m high, '
          f'{np.hypot(*cam.pos[:2]):.1f} m away, turned {np.degrees(cam.turn):.0f}, tilted {np.degrees(cam.tilt):.0f} degrees', flush=True)
    if not solved:
        print('No believable camera fits these two points, so a usual one is used. Check the points, see --contacts.')

    # place the bike: nearly full width, a bit below the middle, and never under the text in the upper part
    s = min(FILL * W / (x1 - x0), 0.60 * H / (y1 - y0))
    mid = max(0.54 * H, 0.32 * H + s * (y1 - y0) / 2)
    dx, dy = W / 2 - s * (x0 + x1) / 2, mid - s * (y0 + y1) / 2
    cam = cam.place(s, dx, dy)

    # the bike in its final size, with room around it
    e = 24
    bx0, by0 = int(s * x0 + dx) - e, int(s * y0 + dy) - e
    bw, bh = int(s * (x1 - x0)) + 2 * e, int(s * (y1 - y0)) + 2 * e
    src = ((bx0 - dx) / s, (by0 - dy) / s, (bx0 + bw - dx) / s, (by0 + bh - dy) / s)
    pad = int((e + 1) / s) + 1                          # the bike may touch the edge of the photo
    src = [v + pad for v in src]

    def take(q, beyond):
        return resize(np.pad(q, pad, beyond), (bw, bh), Image.LANCZOS, src).clip(0, 1)
    rgb, m = np.dstack([take(rgb[..., i], 'edge') for i in range(3)]), take(m, 'constant')
    # where the tyres touch the floor; for this the bike is treated as standing in the plane of its wheels
    X, Y = np.meshgrid(np.arange(bw) + bx0 + 0.5, np.arange(bh) + by0 + 0.5)
    q = np.linalg.inv(cam.matrix()[:, [0, 2, 3]]) @ np.stack([X.ravel(), Y.ravel(), np.ones(X.size)])
    x, z = (q[:2] / q[2]).reshape(2, bh, bw).astype(np.float32)
    near_floor = np.clip(1 - z / 0.16, 0, 1) * np.clip((0.35 - abs(abs(x) - WHEELBASE / 2)) / 0.1, 0, 1)
    rgb = viewport_look(rgb, m, near_floor ** 1.5, np.clip(0.45 * s * grow, 0.1, 0.5))
    print(f'bike ready after {time.time() - t0:.0f} s', flush=True)

    # twice the size, so that moving it by parts of a pixel does not make it blurry and sharp in turns
    card = resize(np.dstack([rgb * m[..., None], m]), (2 * bw, 2 * bh), Image.LANCZOS)
    card = (np.clip(card, 0, 1) * 255).round().astype(np.uint8)
    card = Image.frombuffer('RGBa', (2 * bw, 2 * bh), card.tobytes(), 'raw', 'RGBa', 0, 1)
    n = round(a.seconds * a.fps)
    os.makedirs(a.out, exist_ok=True)

    def frame(i):
        view = cam.back(PUSH * (1 - i / max(n - 1, 1)) ** 2)                   # slows down and stops on the last picture
        # from this picture to the last one, through the plane of the wheels, then into the card
        to = cam.matrix()[:, [0, 2, 3]] @ np.linalg.inv(view.matrix()[:, [0, 2, 3]])
        to = np.array([[2, 0, -2 * bx0], [0, 2, -2 * by0], [0, 0, 1]]) @ to @ np.array([[1, 0, 0], [0, 1, by0], [0, 0, 1]])
        b = np.asarray(card.transform((W, bh), Image.PERSPECTIVE, (to / to[2, 2]).ravel()[:8], Image.BICUBIC), np.float32)
        out = floor(view, W, H)
        mask = np.zeros((H, W), np.uint8)
        y0, y1 = max(by0, 0), min(by0 + bh, H)
        b = b[y0 - by0:y1 - by0]
        out[y0:y1] = out[y0:y1] * (1 - b[..., 3:] / 255) + b[..., :3]
        mask[y0:y1] = b[..., 3]
        name = os.path.join(a.out, f'{{}}{i + 1:04d}.{{}}')
        Image.fromarray((out + 0.5).clip(0, 255).astype(np.uint8)).save(name.format('i', 'png'), compress_level=2)
        Image.fromarray(mask).save(name.format('m', 'png'), compress_level=2)
        with open(name.format('a', 'json'), 'w') as f:
            json.dump(view.axes(), f)
    with ThreadPoolExecutor(THREADS) as ex:
        list(ex.map(frame, range(n)))
    ends = [cam.pixel((x, 0, 0)).round(1).tolist() for x in (-WHEELBASE / 2, 0, WHEELBASE / 2)]
    with open(os.path.join(a.out, 'info.json'), 'w') as f:
        json.dump({'fps': a.fps, 'size': [W, H], 'frames': n, 'contacts_photo': in_photo,
                   'contacts': [ends[0], ends[2]], 'crossing': ends[1],
                   'camera': {'solved': solved, 'lens_mm': lens, 'position_m': cam.pos.round(3).tolist(),
                              'turn_deg': round(float(np.degrees(cam.turn)), 2), 'tilt_deg': round(float(np.degrees(cam.tilt)), 2),
                              'focal_px': round(float(cam.f), 1),
                              'centre_px': [round(float(cam.cx), 1), round(float(cam.cy), 1)]}}, f, indent=1)
    print(f'{n} pictures in {a.out} after {time.time() - t0:.0f} s')


if __name__ == '__main__':
    main()
