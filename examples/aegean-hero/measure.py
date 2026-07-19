#!/usr/bin/env python3
"""Measure text-block geometry in both target and render, print deltas.

Both images are 1194x784 panel-space, so coordinates compare directly.
"""
import sys
import numpy as np
from PIL import Image

# Dark ink on a cream panel, so the mask is inverted (lum < thr).
INVERT = False

BANDS = [
    # name,           x0,   x1,   y0,   y1,  thr, rowgap, colgap
    ("brand",          40,  320,   35,   90, 175, 5, 40),
    ("kicker",         40,  400,  178,  205, 150, 5, 40),
    ("headline",       40,  700,  225,  440, 190, 6, 70),
    ("para",           40,  600,  485,  585, 140, 6, 70),
    # never measured before the clip fix — the render simply ended at x=1400
    ("book-btn",     1370, 1580,   30,   95, 150, 6, 60),
    ("burger",       1585, 1640,   30,   95, 150, 6, 40),
    ("rating",       1290, 1660,  820,  890, 150, 6, 80),
]


def runs(mask, gap=1):
    idx = np.where(mask)[0]
    if len(idx) == 0:
        return []
    out = [[idx[0], idx[0]]]
    for i in idx[1:]:
        if i - out[-1][1] <= gap:
            out[-1][1] = i
        else:
            out.append([i, i])
    return out


def measure(path):
    lum = np.array(Image.open(path).convert("RGB")).astype(int).mean(axis=2)
    result = {}
    for name, x0, x1, y0, y1, thr, rg, cg in BANDS:
        sub = (lum[y0:y1, x0:x1] < thr) if INVERT else (lum[y0:y1, x0:x1] > thr)
        lines = []
        for r0, r1 in runs(sub.any(axis=1), rg):
            cs = runs(sub[r0 : r1 + 1].any(axis=0), cg)
            if not cs:
                continue
            lines.append(
                {
                    "y": y0 + r0,
                    "h": r1 - r0 + 1,
                    "x": x0 + cs[0][0],
                    "w": cs[-1][1] - cs[0][0] + 1,
                }
            )
        result[name] = lines
    return result


def check_sizes(pa, pb):
    """Refuse to diff mismatched canvases.

    A clipped render is still a valid PNG, so every band beyond the cut simply
    reports whatever noise is there — or nothing — and the table looks fine.
    Comparing different-sized images is never meaningful; say so and stop.
    """
    a, b = Image.open(pa).size, Image.open(pb).size
    if abs(a[0] - b[0]) > 1 or abs(a[1] - b[1]) > 1:
        print(f"\n✗ SIZE MISMATCH — target is {a[0]}x{a[1]}, render is {b[0]}x{b[1]}.")
        print("  The render is clipped or mis-scaled; any diff below would be")
        print("  measuring regions that were never drawn. Fix the render first.\n")
        sys.exit(1)


def main():
    pa = sys.argv[1] if len(sys.argv) > 1 else "out/target.png"
    pb = sys.argv[2] if len(sys.argv) > 2 else "out/render.png"
    check_sizes(pa, pb)
    t = measure(pa)
    r = measure(pb)
    print(f"{'band':<14} {'#':>2}  {'target x,y w×h':>22}   {'render x,y w×h':>22}   delta")
    print("-" * 92)
    for name in t:
        tl, rl = t[name], r[name]
        n = max(len(tl), len(rl))
        for i in range(n):
            a = tl[i] if i < len(tl) else None
            b = rl[i] if i < len(rl) else None
            fmt = lambda d: f"{d['x']:>4},{d['y']:<4} {d['w']:>4}×{d['h']:<3}" if d else " " * 22
            if a and b:
                dx, dy = b["x"] - a["x"], b["y"] - a["y"]
                dw, dh = b["w"] - a["w"], b["h"] - a["h"]
                flag = "  <<<" if max(abs(dx), abs(dy), abs(dw), abs(dh)) > 6 else ""
                delta = f"dx{dx:+4} dy{dy:+4} dw{dw:+4} dh{dh:+3}{flag}"
            else:
                delta = "MISSING in render" if a else "EXTRA in render"
            print(f"{name:<14} {i:>2}  {fmt(a):>22}   {fmt(b):>22}   {delta}")
    print()


if __name__ == "__main__":
    main()
