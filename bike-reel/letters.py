"""Smooths away garbled lettering on a plain part of the bike, such as a brake caliper, and blanks number plates.

    pip install numpy opencv-python-headless pillow        (pillow-heif for HEIC photos; ffmpeg must be installed too)
    python letters.py --clip in.mp4 --out out.mp4 --spot 100:60-122:247,1126,258,1126,243,1195,232,1190
    python letters.py --clip photo.jpg --out plain.png --spot 1512,1121,1530,1127,1504,1214,1486,1207
    python letters.py --clip photo.jpg --out blank.jpg --plate 300,560,470,585,465,628,296,600

In a picture a spot is the four corners around the letters, in pixels, one after the other around the edge. --plate
takes the corners of a number plate and fills it with its own colour. What comes out holds no location data; a picture
without --spot and --plate is copied just for that.
In a clip two things come before them: a picture in which the letters are easy to see, and the first and last
picture in which they show. Pictures are counted from 1. Several --spot are possible. Run it before snow.py, as
flakes in front of the letters would disturb it.

In a clip the corners follow the part from picture to picture. If letters come back some way off, add a second spot
for that stretch. Inside the corners the letters, which are lighter or darker than the part they stand on, are
replaced by the colour around them. Everything else stays as it is.
"""
import argparse
import json
import subprocess
import sys
from fractions import Fraction
from io import BytesIO

import cv2
import numpy as np
from PIL import Image, ImageCms, ImageOps

AROUND = 70                                 # pixels around the letters that are used to follow the part
MARGIN = 4                                  # pixels added on every side of the spot


def read(path):
    """All pictures of the clip as they are stored (brightness, then the two small colour planes), and how it is stored."""
    s = json.loads(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                                   'stream=width,height,r_frame_rate,color_range,color_space,color_primaries,color_transfer',
                                   '-of', 'json', path], capture_output=True, text=True, check=True).stdout)['streams'][0]
    if s['width'] % 2 or s['height'] % 2:
        sys.exit('The width and height of the clip have to be even numbers.')
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], stdout=subprocess.PIPE, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, s['height'] * 3 // 2, s['width']).copy(), s


def write(path, pics, form, rate, sound):
    """Writes pictures as read() gives them, in the same colours, with the sound of another file."""
    same = [v for key, name in (('color_range', '-color_range'), ('color_space', '-colorspace'), ('color_primaries', '-color_primaries'),
                                ('color_transfer', '-color_trc')) if form.get(key, 'unknown') != 'unknown' for v in (name, form[key])]
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', f"{form['width']}x{form['height']}", '-r', str(rate),
                    '-i', '-', '-i', sound, '-map', '0:v', '-map', '1:a?', '-c:a', 'copy', '-c:v', 'libx264', '-crf', '10', '-preset', 'medium',
                    '-pix_fmt', 'yuv420p', *same, '-t', f'{len(pics) / Fraction(str(rate)):.6f}', '-movflags', '+faststart', path], input=pics.tobytes(), check=True)


def follow(a, b, box):
    """Where the four corners are in picture b, if they are at box in picture a; None if the part is lost."""
    h, w = a.shape
    lo, hi = np.maximum(box.min(0) - AROUND, 0).astype(int), np.minimum(box.max(0) + AROUND, (w, h)).astype(int)
    if (hi - lo).min() < 12:
        return None
    where = np.zeros_like(a)
    where[lo[1]:hi[1], lo[0]:hi[0]] = 255
    p = cv2.goodFeaturesToTrack(a, 300, 0.005, 4, mask=where)
    if p is None or len(p) < 6:
        return None
    look = dict(winSize=(21, 21), maxLevel=3)
    q, ok, _ = cv2.calcOpticalFlowPyrLK(a, b, p, None, **look)
    r, back, _ = cv2.calcOpticalFlowPyrLK(b, a, q, None, **look)
    good = (ok[:, 0] == 1) & (back[:, 0] == 1) & (np.hypot(*(p - r)[:, 0].T) < 1)
    if good.sum() < 6:
        return None
    m, inside = cv2.estimateAffinePartial2D(p[good], q[good], ransacReprojThreshold=1.5)
    if m is None or inside.sum() < 6:
        return None
    return box @ m[:, :2].T + m[:, 2]


def plain(planes, box):
    """Replaces the letters inside the box by what is around them. planes: brightness and two colour planes, changed in place."""
    h, w = planes[0].shape
    step = w // planes[1].shape[1]                                          # 2 if the colour planes are half as wide and high
    short = min(np.hypot(*(box[i] - box[i - 1])) for i in range(4))
    unit = lambda v: v / max(np.hypot(*v), 1e-6)
    wide = np.array([box[i] + MARGIN * (unit(box[i] - box[i - 1]) + unit(box[i] - box[(i + 1) % 4])) for i in range(4)])
    lo, hi = np.maximum(wide.min(0) - 12, 0).astype(int) // 2 * 2, np.minimum(wide.max(0) + 14, (w, h)).astype(int) // 2 * 2
    if (hi - lo).min() < 4:
        return
    area = np.zeros((hi - lo)[::-1], np.uint8)
    cv2.fillConvexPoly(area, np.round(wide - lo).astype(np.int32), 255)
    light = planes[0][lo[1]:hi[1], lo[0]:hi[0]]
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * max(1, round(0.4 * short)) + 1,) * 2)
    letter = np.maximum(cv2.morphologyEx(light, cv2.MORPH_TOPHAT, k), cv2.morphologyEx(light, cv2.MORPH_BLACKHAT, k)) > 4
    letter = cv2.dilate((letter & (area > 0)).astype(np.uint8), np.ones((3, 3), np.uint8)) & (area > 0)
    for plane, by in zip(planes, (1, step, step)):
        part = plane[lo[1] // by:hi[1] // by, lo[0] // by:hi[0] // by]
        size = part.shape[::-1]
        mask = (cv2.resize(letter.astype(np.float32), size, interpolation=cv2.INTER_AREA) > 0).astype(np.uint8)
        where = cv2.resize(area, size, interpolation=cv2.INTER_NEAREST)
        blur = 2.2 / by
        new = cv2.inpaint(part, mask, 4, cv2.INPAINT_TELEA).astype(np.float32)
        inner = (where > 0).astype(np.float32)                              # a light blur, from the inside only, evens out the rest
        even = cv2.GaussianBlur(new * inner, (0, 0), blur) / np.maximum(cv2.GaussianBlur(inner, (0, 0), blur), 1e-3)
        soft = cv2.GaussianBlur(cv2.erode(where, np.ones((3, 3), np.uint8)), (0, 0), blur * 0.7) / 255.0
        part[:] = np.clip(part + (even - part) * soft + 0.5, 0, 255).astype(np.uint8)


def corners(text):
    try:
        return np.array([float(v) for v in text.split(',')]).reshape(4, 2)
    except ValueError:
        sys.exit(f'{text} should be four corners: x1,y1,x2,y2,x3,y3,x4,y4')


def blank(im, box):
    """Fills a number plate with its own most common colour."""
    area = np.zeros(im.shape[:2], np.uint8)
    cv2.fillConvexPoly(area, np.round(box).astype(np.int32), 255)
    inside = im[area > 0]
    light = inside.mean(1)
    count, edge = np.histogram(light, 12)
    k = count.argmax()
    colour = inside[(light >= edge[k]) & (light <= edge[k + 1])].mean(0)
    soft = cv2.GaussianBlur(cv2.dilate(area, np.ones((3, 3), np.uint8)), (0, 0), 1)[..., None] / 255.0
    soft[area > 0] = 1                                                      # nothing of the letters may shine through
    im[:] = np.clip(im + (colour - im) * soft + 0.5, 0, 255).astype(np.uint8)


def photo(path):
    """The photo the right way up. Phones save wide colours; what comes out has the usual ones, so no service misreads them."""
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except ImportError:
        pass
    try:
        im = Image.open(path)
        icc = im.info.get('icc_profile')
        im = ImageOps.exif_transpose(im).convert('RGB')
    except OSError:
        sys.exit(f'{path} is not a picture that can be read. A HEIC photo needs "pip install pillow-heif", or save it as JPG.')
    if icc:
        try:
            im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(BytesIO(icc)), ImageCms.createProfile('sRGB'))
        except ImageCms.PyCMSError:
            pass
    return np.array(im)[:, :, ::-1].copy()


def still(path, spots, plates, out):
    im = photo(path)
    planes = [p.copy() for p in cv2.split(cv2.cvtColor(im, cv2.COLOR_BGR2YCrCb))]
    before = [p.copy() for p in planes]
    for text in spots:
        plain(planes, corners(text))
    touched = np.any([p != q for p, q in zip(planes, before)], 0)
    im[touched] = cv2.cvtColor(cv2.merge(planes), cv2.COLOR_YCrCb2BGR)[touched]
    for text in plates:
        blank(im, corners(text))
    cv2.imwrite(out, im)
    print(out)


def spot(text, n):
    try:
        at, span, box = text.split(':')
        first, last = (int(v) for v in span.split('-'))
        at = int(at)
    except ValueError:
        sys.exit(f'--spot {text} should look like 100:60-122:x1,y1,x2,y2,x3,y3,x4,y4')
    if not 1 <= first <= at <= last <= n:
        sys.exit(f'--spot {text}: the pictures have to be in order and between 1 and {n}.')
    return at - 1, first - 1, last - 1, corners(box)


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--clip', required=True, help='clip or single picture')
    ap.add_argument('--out', required=True)
    ap.add_argument('--spot', action='append', default=[], help='may be given several times')
    ap.add_argument('--plate', action='append', default=[], help='corners of a number plate, single pictures only')
    a = ap.parse_args()
    if a.clip.lower().endswith(('.png', '.jpg', '.jpeg', '.webp', '.heic', '.heif')):
        still(a.clip, a.spot, a.plate, a.out)
        sys.exit()
    if a.plate or not a.spot:
        ap.error('a clip needs at least one --spot; --plate works on single pictures only')
    pics, form = read(a.clip)
    h, w = form['height'], form['width']
    grey = pics[:, :h].copy()                       # following needs the letters, so it looks at the untouched pictures
    for text in a.spot:
        at, first, last, box = spot(text, len(pics))
        done = {at: box}
        for way, end in ((1, last), (-1, first)):
            b = box
            for i in range(at, end, way):
                b = follow(grey[i], grey[i + way], b)
                if b is None:
                    print(f'spot at picture {at + 1}: lost at picture {i + way + 1}')
                    break
                done[i + way] = b
        for i, b in done.items():
            plain([pics[i, :h], *pics[i, h:].reshape(2, h // 2, w // 2)], b)
        print(f'spot at picture {at + 1}: smoothed in pictures {min(done) + 1} to {max(done) + 1}')
    write(a.out, pics, form, form['r_frame_rate'], a.clip)
    print(a.out)
