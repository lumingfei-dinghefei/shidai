"""Build launcher icons from the user-chosen source artwork:
light-blue background + white drawstring bag + blue link symbol.
Source: pass your icon artwork path as argv[1] (or set SHIDAI_ICON_SRC).

Method: sample the background blue, extract the bag+link subject by
distance-from-background alpha (white bag and dark-blue outline are far
from the light blue; link holes stay background), then compose:
- adaptive background: solid sampled blue (432px)
- adaptive foreground: subject at ~64% height, centred (safe zone)
- legacy mipmap densities: blue square + subject ~80% height
- round variants: circle-masked, subject ~72% so nothing is clipped
"""
from PIL import Image, ImageDraw
import math, os

ROOT = os.path.dirname(os.path.abspath(__file__))
RES = os.path.join(ROOT, 'res')
import sys
SRC = sys.argv[1] if len(sys.argv) > 1 else os.environ.get('SHIDAI_ICON_SRC', os.path.join(ROOT, 'icon_source.webp'))

src = Image.open(SRC).convert('RGB')
W, H = src.size
px = src.load()

# --- sample background blue from several flat areas ---
samples = [(200, 800), (1400, 800), (800, 120), (250, 250), (1350, 1350), (800, 1500)]
cols = [px[x, y] for x, y in samples]
bg_color = tuple(sorted(c[i] for c in cols)[len(cols) // 2] for i in range(3))
print('sampled bg', bg_color, '#%02X%02X%02X' % bg_color)

# --- subject alpha by distance from bg colour ---
# Restrict to a generous box around the subject so the white corners of
# the source (outside its rounded square) never leak in.
box = (int(W * 0.20), int(H * 0.12), int(W * 0.80), int(H * 0.92))
crop = src.crop(box)
cw, ch = crop.size
cp = crop.load()
alpha = Image.new('L', (cw, ch), 0)
ap = alpha.load()
for y in range(ch):
    for x in range(cw):
        r, g, b = cp[x, y]
        dist = math.sqrt((r - bg_color[0]) ** 2 + (g - bg_color[1]) ** 2 + (b - bg_color[2]) ** 2)
        # bg ~0, white bag ~120, outline >>; ramp 25..70 for clean edges
        a = int(max(0, min(255, (dist - 25) * 255 / 45)))
        ap[x, y] = a
subject = crop.convert('RGBA')
subject.putalpha(alpha)
bbox = alpha.getbbox()
print('subject bbox in crop', bbox)
subject = subject.crop(bbox)
print('subject size', subject.size)


def compose(size, subject_height_ratio):
    canvas = Image.new('RGBA', (size, size), bg_color + (255,))
    th = int(size * subject_height_ratio)
    tw = int(subject.width * th / subject.height)
    if tw > size * 0.92:
        tw = int(size * 0.92)
        th = int(subject.height * tw / subject.width)
    sub = subject.resize((tw, th), Image.LANCZOS)
    canvas.alpha_composite(sub, ((size - tw) // 2, (size - th) // 2))
    return canvas


# --- adaptive layers (432px = 108dp @ xxxhdpi) ---
os.makedirs(f'{RES}/drawable-xxxhdpi', exist_ok=True)
Image.new('RGB', (432, 432), bg_color).save(f'{RES}/drawable-xxxhdpi/ic_launcher_background.png')
fg = Image.new('RGBA', (432, 432), (0, 0, 0, 0))
th = int(432 * 0.64)
tw = int(subject.width * th / subject.height)
fg.alpha_composite(subject.resize((tw, th), Image.LANCZOS),
                   ((432 - tw) // 2, (432 - th) // 2))
fg.save(f'{RES}/drawable-xxxhdpi/ic_launcher_foreground.png')

# --- legacy densities ---
dens = {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}
for name, size in dens.items():
    os.makedirs(f'{RES}/mipmap-{name}', exist_ok=True)
    compose(size * 4, 0.80).resize((size, size), Image.LANCZOS).convert('RGB') \
        .save(f'{RES}/mipmap-{name}/ic_launcher.png')
    big = compose(size * 4, 0.72)
    mask = Image.new('L', (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, size * 4, size * 4], fill=255)
    out = Image.new('RGBA', (size * 4, size * 4), (0, 0, 0, 0))
    out.paste(big, (0, 0), mask)
    out.resize((size, size), Image.LANCZOS).save(f'{RES}/mipmap-{name}/ic_launcher_round.png')

compose(1024, 0.76).convert('RGB').save(os.path.join(ROOT, 'icon_preview.png'))
print('icon done')
