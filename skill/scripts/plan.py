#!/usr/bin/env python3
"""Survey a source image and propose a build plan.

    plan.py <source-image>

Reports dimensions, estimates payload cost, and — for anything taller than a
single viewport — proposes horizontal section seams so the design can be built
and verified one band at a time instead of all at once.

Seams are found where the page's background changes: a full-page composition is
almost always a stack of bands with different background colours, and the row
where the dominant colour flips is where a designer would have cut a section.
"""
import sys

import numpy as np
from PIL import Image

# Above this height, build in sections rather than one frame.
TALL_PX = 1600
# Rough ceiling before a scene.json becomes unpleasant to move through Figma.
PAYLOAD_WARN_MB = 8


def row_signature(a, step=4):
    """Median colour per row, subsampled across x for speed."""
    return np.median(a[:, ::step, :], axis=1)


def find_seams(a, min_band=260, tol=14):
    """Rows where the dominant background colour changes on a QUIET row.

    A run of rows sharing a background is a band, and the first row of each new
    band is a candidate seam. But a photograph also shifts colour gradually down
    its height, which would carve the hero into strips. A genuine section
    boundary is a row with little going on horizontally, so a candidate is only
    accepted where the row's edge energy sits in the bottom half of the page —
    that is the difference between "the background changed" and "the picture
    changed".
    """
    sig = row_signature(a)
    ink = ink_profile(a)
    quiet = np.median(ink)

    seams = [0]
    anchor = sig[0]
    for y in range(1, len(sig)):
        changed = np.abs(sig[y] - anchor).sum() > tol * 3
        if not changed:
            continue
        anchor = sig[y]
        # Look for the quietest row within a small window — the seam itself is
        # often a hairline or a shadow rather than the exact colour flip.
        lo, hi = max(0, y - 12), min(len(ink), y + 12)
        cut = lo + int(np.argmin(ink[lo:hi]))
        if ink[cut] <= quiet and cut - seams[-1] >= min_band:
            seams.append(cut)

    seams.append(len(sig))
    if len(seams) > 2 and seams[-1] - seams[-2] < min_band:
        seams.pop(-2)
    return seams


def ink_profile(a):
    """Per-row edge energy — how much is actually going on at each height."""
    g = a.mean(axis=2)
    return np.abs(np.diff(g, axis=1)).mean(axis=1)


def main():
    src = sys.argv[1]
    im = Image.open(src).convert("RGB")
    a = np.array(im).astype(int)
    h, w = a.shape[:2]

    print(f"source      {src}")
    print(f"dimensions  {w} x {h}  (aspect {w/h:.2f}, {w*h/1e6:.1f} MP)")

    ink = ink_profile(a)
    busy = float(ink.mean())
    print(f"ink energy  {busy:.1f}  ({'dense' if busy > 12 else 'sparse'})")

    if h <= TALL_PX:
        print(f"\nplan        SINGLE FRAME  ({w} x {h})")
        print("            Build as one #frame. No sectioning needed.")
    else:
        seams = find_seams(a)
        print(f"\nplan        {len(seams)-1} SECTIONS — build and verify one at a time")
        print("            Each becomes its own index-NN.html -> scene-NN.json,")
        print("            merged into one parent frame by src/merge.mjs.\n")
        print(f"            {'#':>2}  {'y range':>13}  {'height':>6}  {'ink':>5}  bg")
        for i in range(len(seams) - 1):
            y0, y1 = seams[i], seams[i + 1]
            bg = np.median(a[y0:y1, ::4, :], axis=(0, 1)).astype(int)
            print(
                f"            {i+1:>2}  {y0:>5}..{y1:<6}  {y1-y0:>6}  "
                f"{ink[y0:y1].mean():>5.1f}  #{bg[0]:02X}{bg[1]:02X}{bg[2]:02X}"
            )

    # Payload estimate: every raster placed in the design ships as base64 inside
    # scene.json, at ~1.37x its file size.
    approx_mb = (w * h * 3 * 0.25) / 1e6 * 1.37
    print(f"\npayload     ~{approx_mb:.1f} MB per full-bleed photo carried into scene.json")
    if approx_mb > PAYLOAD_WARN_MB:
        print("            ⚠ Downscale photos before embedding, or the plugin drop")
        print("              becomes slow. 2x the placed size is plenty.")


if __name__ == "__main__":
    main()
