# Sieve mark: a sphere of hexagon cells (a sieve mesh), white cell in the middle.
# Hex grid mapped onto a sphere so cells compress toward the rim. Run: python3 build.py
import math
ORANGE, WHITE = "#E8561F", "#FFFFFF"
C, R = 256, 214
RG = 4.6                       # grid radius (in cell-circumradius units) that maps to the rim
def sphere(x, y):
    r = math.hypot(x, y)
    if r == 0: return C, C
    th = min(r / RG, 1) * math.pi / 2
    k = R * math.sin(th) / r
    return C + x * k, C + y * k
def cell(cx, cy):
    return [sphere(cx + math.cos(math.radians(60 * i + 30)), cy + math.sin(math.radians(60 * i + 30))) for i in range(6)]
cells = []
w, h = math.sqrt(3), 1.5        # pointy-top hex spacing
for row in range(-6, 7):
    for col in range(-6, 7):
        cx = (col + (0.5 if row % 2 else 0)) * w; cy = row * h
        if math.hypot(cx, cy) <= RG * 0.97: cells.append((cx, cy))
def d(pts):
    cx = sum(x for x, _ in pts) / 6; cy = sum(y for _, y in pts) / 6
    pts = [(cx + (x - cx) * 0.86, cy + (y - cy) * 0.86) for x, y in pts]
    return "M" + "L".join(f"{x:.1f} {y:.1f}" for x, y in pts) + "Z"
rest = "".join(d(cell(*c)) for c in cells if c != (0, 0))
def art(ink):
    return f'<path fill="{ink}" stroke="{ink}" stroke-width="5" stroke-linejoin="round" d="{rest}"/>'
def svg(inner, bg=""):
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-labelledby="t">'
            f'<title id="t">Sieve</title>{bg}{inner}</svg>')
open("sieve-hex.svg", "w").write(svg(art(ORANGE)))
open("sieve-hex-white.svg", "w").write(svg(art(WHITE)))
open("sieve-hex-tile.svg", "w").write(svg(art(WHITE), f'<rect width="512" height="512" rx="112" fill="{ORANGE}"/>'))
