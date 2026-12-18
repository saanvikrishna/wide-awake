"""Draws the Marketplace logo and banner from the app's own eye mark (icons.tsx Logo)."""
from PIL import Image, ImageDraw, ImageFont

DARK, WHITE, AMBER = (16, 24, 40), (255, 255, 255), (245, 158, 11)

def cubic(p0, p1, p2, p3, n=40):
    return [tuple((1-t)**3*a + 3*(1-t)**2*t*b + 3*(1-t)*t**2*c + t**3*d for a, b, c, d in zip(p0, p1, p2, p3))
            for t in (i / n for i in range(n + 1))]

EYE = (cubic((4.4, 12), (6.5, 8.5), (9, 6.8), (12, 6.8)) + cubic((12, 6.8), (15, 6.8), (17.5, 8.5), (19.6, 12))
       + cubic((19.6, 12), (17.5, 15.5), (15, 17.2), (12, 17.2)) + cubic((12, 17.2), (9, 17.2), (6.5, 15.5), (4.4, 12)))

def mark(size, tile=True):
    s = 8  # supersample
    img = Image.new('RGBA', (size * s, size * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    k = size * s / 24
    if tile:
        d.rounded_rectangle([0, 0, size * s - 1, size * s - 1], radius=6 * k, fill=DARK)
    d.polygon([(x * k, y * k) for x, y in EYE], fill=WHITE)
    for r, col in ((2.8, AMBER), (1.2, DARK)):
        d.ellipse([(12 - r) * k, (12 - r) * k, (12 + r) * k, (12 + r) * k], fill=col)
    return img.resize((size, size), Image.LANCZOS)

mark(144).save('logo-144.png')
mark(512).save('logo-512.png')

W, H = 1120, 548
banner = Image.new('RGB', (W, H), DARK)
banner.paste(mark(180, tile=False), (90, (H - 180) // 2 - 40), mark(180, tile=False))
d = ImageDraw.Draw(banner)
bold = ImageFont.truetype('C:/Windows/Fonts/segoeuib.ttf', 72)
reg = ImageFont.truetype('C:/Windows/Fonts/segoeui.ttf', 30)
d.text((310, 150), 'Wide Awake', font=bold, fill=WHITE)
d.text((312, 250), 'Decoy requests that check your', font=reg, fill=(208, 213, 221))
d.text((312, 292), 'approvers are still reading.', font=reg, fill=(208, 213, 221))
d.text((312, 360), 'For Jira approval workflows', font=reg, fill=AMBER)
banner.save('banner-1120x548.png')
print('ok')
