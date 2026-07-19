# img2figma

Turn a flat image — a screenshot, mockup or concept render — into a **real,
editable Figma file**: auto-layout frames, editable text, true vector logos,
per-side strokes, and actual components with instances.

It's not perfect, and Claude doesn't know how to sound like a functioning member of society, but here's a research skill. I'd love if someone could complete it!

![Aegean Escapes, source above and reconstruction below](docs/aegean-page-compare.jpg)

---

## The idea

**Never build from an impression of the image. Build from measured values.**

The pipeline puts hand-authored HTML in the middle:

```
source.png
   │  measure      panel bounds, element geometry, colours
   ▼
index.html         authored against those numbers — nothing guessed
   │  render       headless Chromium at 1:1
   │  diff         per-element dx/dy/dw/dh, iterate to ±2px
   │  extract      getComputedStyle → scene.json
   │  verify       mock-Figma position + text-loss checks
   ▼
Figma plugin       drop scene.json
```

The DOM is where the precision lives. Corner radii, shadows, gradients, opacity
and exact spacing are trivially exact via `getComputedStyle()` and near-impossible
to recover from pixels. The screenshot→HTML hop is the only lossy step — and
because a human (or an agent with a ruler) authors that step against
measurements, nothing is inferred. Everything after it is measurement.

### The hard ceiling, stated up front

**Alpha compositing is unrecoverable from an image.** A screenshot is already
composited: `rgba(0,0,0,0.5)` over white and opaque `#808080` are byte-identical.
You cannot recover opacity, `backdrop-filter` or blend modes from pixels. Any
colour extracted from an image is a *resolved* colour that breaks the moment the
background changes. That is a theoretical limit, not an engineering gap.

---

## Results

| Design | Nodes | Components | Verify | Geometry |
|---|---|---|---|---|
| SimGains hero | 41 | — | PASS | **0.00px** |
| Nominal landing | 78 | — | PASS | 1.00px |
| Aegean hero | 62 | — | PASS | 0.01px |
| Aegean full page | 160 | **8 / 20 instances** | PASS | 1.00px |

Text-block accuracy against the source, after iteration: cap heights matched
exactly (`dh +0`), positions within ±2px, several elements landing at `dx +0
dw +0`.

<details>
<summary>More comparisons</summary>

**SimGains** — dark racing hero, brand font, true vector logo
![](docs/simgains-compare.jpg)

**Nominal** — light SaaS landing, serif display, floating pills
![](docs/nominal-compare.jpg)

**Aegean hero** — full-bleed photography with a gradient scrim
![](docs/aegean-hero-compare.jpg)

</details>

---

## What makes it hold up

### Propose-then-verify auto-layout

Naively mapping flex → auto-layout produces output that *looks* plausible and
silently moves things, because CSS has `margin: auto`, baseline alignment and
`flex-grow` that Figma has no equivalent for. So every flex container is built
as auto-layout, then **each child's resulting position is compared against where
the browser actually put it**. Over 1.5px, that frame is demoted to absolute
rather than left subtly wrong.

`margin-left: auto` is the case that proves it. Chrome's `getComputedStyle`
reports the *used pixel value*, never the string `"auto"`, so the intent is
undetectable from styles. The first proposal lands ~1000px off, verification
catches it, and `SPACE_BETWEEN` recovers it exactly.

### Intrinsic sizing is probed, not read

Figma's HUG/FILL cannot be read off computed styles — `width: 200px` and a
content-derived 200px look identical. So the extractor **probes** it: force
`max-content`, see whether the box actually moves, restore. On the Aegean page
that yields hugging frames for every pill, nav cell and card.

### Real components

`data-component` / `data-variant` in the markup become real Figma components:
the first element with a key is promoted to a `COMPONENT`, later ones become
`createInstance()` with text, image **and colour** differences applied as
overrides.

```html
<span class="btn" data-component="btn" data-variant="primary">Explore</span>
<div class="dest-card" data-component="dest-card">…</div>
```

The Aegean page collapses to 8 components driving 20 instances. Edit the
destination card once; all four update.

### Long pages are built in sections

`plan.py` surveys the source first — dimensions, ink density, payload cost — and
for anything tall proposes horizontal seams by finding rows where the dominant
background colour changes **on a quiet row**. That qualifier matters: a
photograph shifts colour down its height too, and without it the hero gets
carved into strips.

Each section is built and verified independently, then `merge.mjs` stacks them
into a page frame using vertical auto-layout, deduplicating shared assets.

---

## Usage

```bash
# scaffold a project from a source image
skill/scripts/init.sh my-design ~/Desktop/mockup.png
cd my-design

python3 src/plan.py assets/source.png     # survey before building
# ...author index.html against measured values...
node src/render.mjs                        # -> out/render.png
python3 src/measure.py                     # per-element diff; iterate
node src/extract.mjs                       # -> plugin/scene.json
node src/sim.mjs                           # verify without opening Figma
```

### The plugin

The Figma side lives in [`plugin/`](plugin/) — three files, no build step, no
dependencies. See [`plugin/README.md`](plugin/README.md).

**Figma desktop app required** (plugin development isn't available in the
browser):

`Menu → Plugins → Development → Import plugin from manifest…` → `plugin/manifest.json`

Run it, drop `scene.json` on the drop zone. One plugin serves every design;
`scene.json` is the only thing that changes.

It runs fully offline — `networkAccess` is `["none"]` and it makes no requests
of any kind.

> Not yet on the Figma Community. Publishing is a manual flow in the desktop app
> with no API, so it needs a human to click through it —
> [`plugin/README.md`](plugin/README.md) has the steps and
> [`docs/plugin-cover.jpg`](docs/plugin-cover.jpg) is a cover to start from.

### As a Claude Code skill

Copy `skill/` to `~/.claude/skills/img2figma/` and invoke with `/img2figma`.
`SKILL.md` carries the full method; `reference/gotchas.md` carries the failures.

---

## Fonts

**No font files are included.** The examples reference Blender Pro, which is
commercially licensed — supply your own copy locally.

Figma only reads **installed system fonts**, and only scans them at launch:

- `.woff2` cannot be installed on macOS. Convert with fontTools (`ft.flavor = None`).
- Per-weight families (`Blender Pro Bold`, `Blender Pro Heavy`) show up as
  *separate families*. Merge them into one family with proper typographic names
  (nameID 16/17) or the picker is a mess.
- **Restart Figma** after installing.

If a font is missing the plugin substitutes Inter, pins the measured geometry so
auto-layout doesn't drift, and tells you which families it swapped.

---

## Honest limitations

- **Fonts in the examples are substitutes.** Newsreader and Playfair Display
  stand in for the originals' real faces; icons are hand-approximations.
- **Photographs are photographs.** A mockup's hero has its UI baked into the
  pixels, so cropping it as a background ghosts the original text. Use a clean
  plate.
- **Gradient conversion is approximate.** CSS radial gradients map onto Figma's
  `gradientTransform` with an ellipse approximation. Unparseable backgrounds are
  reported as warnings, never dropped silently.
- **`sim.mjs` is a mock**, not Figma. It reproduces auto-layout placement well
  enough to test the verify logic; it does not test real font metrics, vector
  import or image decoding.
- **Examples don't run from a clean clone** — source mockups and fonts are
  deliberately excluded. The `index.html` files are here to read.

---

## Why `gotchas.md` exists

Every bug in [`skill/reference/gotchas.md`](skill/reference/gotchas.md) was live
while the verifier reported `PASS` at ≤1.00px. A position check cannot see:

- text missing entirely — the box is still there, and correct
- text rendering left when it should be centred — the *element* box is right
- an image squashed to the wrong aspect — the box is right, the content isn't
- a background or border never emitted — the frame is the right size
- **16% of the design never rendered at all** — a clipped screenshot is a
  perfectly valid PNG

The meta-lesson, and the reason the file is worth reading: **verification only
covers what you thought to measure.** When something is wrong in Figma but green
in the check, the check is wrong — go widen it, don't re-run it.

---

## Prior art

URL-source tools (html.to.design, Builder.io's `html-to-figma`) walk a live DOM
and are accurate for the same reason this is. Builder's converter makes every
element an absolutely-positioned rectangle with no auto-layout;
`web-to-figma`'s Kiwi clipboard encoder does propose-then-verify, which is the
technique worth stealing regardless of architecture.

If you have a URL, use one of those — don't go through pixels at all. This is
for when all you have is an image.

## Licence

MIT for the tooling. Reconstructed designs belong to their respective owners and
are included only as before/after comparisons.
