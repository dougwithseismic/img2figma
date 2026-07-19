# Gotchas — every one of these passed a green geometry check

This file exists because a position check is a weak test. Each bug below was
live while `sim.mjs` reported `PASS` at ≤1.00px. If you add a feature to the
extractor, assume it has a failure mode that geometry cannot see, and add a
check that can.

---

## The meta-lesson

**Verification only covers what you thought to measure.**

The extractor compares element boxes. That silently accepts:
- text that is missing entirely (the box is still there, and correct)
- text that renders left when it should be centred (the *element* box is right)
- an image squashed to the wrong aspect (the box is right, the content is not)
- a background or border that was never emitted (the frame is the right size)

Every bug in this file is one of those. When something is wrong in Figma but
green in the check, the check is wrong — go widen it, don't re-run it.

---

## 1. `<br>` drops the entire text run

**Symptom:** headline arrives in Figma as an empty frame containing two empty
frames. The copy is simply gone.

**Cause:** `el.children.length === 0` is the leaf-text test. An element with
`<br>` has element children, so it falls through to the container branch and
each `<br>` becomes a 0×53 frame.

**Fix:** treat "children are all `<br>`" as a text leaf, joining childNodes with
`\n`.

**Check that catches it:** compare `#frame`'s `innerText` against the union of
all emitted `characters`.

---

## 2. Mixed text + element children drops the text

**Symptom:** nav links import as just their caret icon — `Meet Our Agents`,
`Solutions`, `Why Nominal`, `Knowledge Base` all lose their labels.

**Cause:** the same leaf test. `<span>Solutions <svg/></span>` has an element
child, so it becomes a FRAME — and iterating `el.children` walks only the
`<svg>`. The bare text node has no element to hang off and is never visited.

**Fix:** walk `el.childNodes`, not `el.children`. Emit `TEXT_NODE`s as synthetic
TEXT nodes, positioned via `document.createRange()` +
`range.getBoundingClientRect()`.

---

## 3. `currentColor` crashes Figma's SVG importer

**Symptom:** `✗ cannot read property 'type' of undefined` — the whole import
dies, with no indication which node caused it.

**Cause:** `figma.createNodeFromSvg()` does not resolve `currentColor`.

**Fix:** in the extractor, `svg.replace(/currentColor/g, cs.color)` — bake the
inherited colour in. Additionally wrap `createNodeFromSvg` in try/catch in the
plugin so one bad glyph cannot abort a whole import.

---

## 4. A TextNode carries no background, border or radius

**Symptom:** pills import as bare text with no coloured capsule. Bordered nav
cells lose their dividers. Buttons lose their fill.

**Cause:** an element that is *both* a text leaf *and* a decorated box gets
emitted as a Figma `TextNode`, which has no `fills` for its box, no `strokes`
and no `cornerRadius`. The decoration is dropped on the floor.

**Fix:** if a text leaf has a background, background-image or any border, emit a
FRAME (carrying fills/stroke/radius) with a single Range-measured TEXT child.

---

## 5. Only reading `borderTopWidth`

**Symptom:** no nav divider rules; no bottom border under the header.

**Cause:** the extractor read `borderTopWidth`/`borderTopColor` only, so every
`border-left`-only or `border-bottom`-only rule vanished.

**Fix:** read all four sides; emit `stroke.sides`; set Figma's
`strokeTopWeight` / `strokeRightWeight` / `strokeBottomWeight` /
`strokeLeftWeight` individually (wrapped in try/catch for older API versions).

---

## 6. Figma TextNodes default to LEFT alignment

**Symptom:** a centred hero headline slams against the left edge of the frame,
hundreds of px from where it should be — while the geometry check reports a
perfect match.

**Cause:** `textAlign` was captured but never applied. A full-width centred
block has a *correct element box* (x=0, w=full) and glyphs that render left.

**Fix, two parts:**
1. Set `t.textAlignHorizontal` from the captured `textAlign`.
2. **Size non-decorated TEXT nodes to their ink box**, measured with a Range,
   rather than the element box. This is what makes the geometry check
   meaningful for text at all — otherwise it is comparing a box whose position
   is unrelated to where the words appear.

---

## 7. `object-fit: fill` into a mismatched aspect ratio

**Symptom:** a photo looks subtly wrong — squashed or stretched — but nothing
errors and every position is exact.

**Cause:** measuring the *source* image's element box and forcing a *different*
asset into it. Aspect 2.50 into a 1.88 box stretches by 33%.

**Fix:** capture `naturalWidth`/`naturalHeight` and warn when
`objectFit === "fill"` and the intrinsic ratio differs from the box ratio by
more than ~2%.

---

## 8. Font substitution silently changes layout

**Symptom:** auto-layout rows drift when the design's font is not installed.

**Cause:** `textAutoResize: WIDTH_AND_HEIGHT` sizes a text box from the *font's*
metrics. Substituting Inter for a missing family changes every box width, and
auto-layout dutifully re-flows around the wrong sizes.

**Fix:** when a font was substituted, pin `textAutoResize: "NONE"` and resize to
the browser-measured box. Warn the user which families were substituted.

---

## 9. `margin-left: auto` is invisible to getComputedStyle

**Symptom:** a `space-between`-style nav lands ~1000px off under auto-layout.

**Cause:** Chrome resolves `margin: auto` to a *used pixel value*; the computed
style never returns the string `"auto"`. There is no way to detect the intent
from styles alone.

**Fix:** this is exactly why propose-then-verify exists. Build auto-layout,
measure the result, and if it disagrees try `SPACE_BETWEEN` before demoting to
absolute.

---

## 10. `el.className` is not a string on SVG elements

**Symptom:** `KeyError: slice(None, 16, None)` or similar when formatting node
names.

**Cause:** SVG elements return an `SVGAnimatedString`, which serialises to an
object.

**Fix:** use `el.getAttribute("class")`.

---

## 11. Editing the wrong copy

**Symptom:** you make a change, re-measure, and the numbers are byte-identical.

**Cause:** a dev server serving a staged copy while you edit the working copy
(or vice versa).

**Fix:** when a diff does not move *at all* after a change, suspect the plumbing
before the code. Identical numbers mean the change never reached the renderer.

---

## 12. A frame wider than the viewport is SQUASHED, not clipped

**Symptom:** the right-hand side of the design is missing from the render — and
every diff still reports convergence, because the bands over that region have no
data to disagree with.

**Cause:** two compounding bugs. `render.mjs` hardcoded a 1400px viewport, and
`<body>` is a flex container — so `#frame` at 1672px, with `flex-shrink: 1` by
default, was laid out at the viewport width. Not merely cropped: **squashed**.
A size assertion reported the frame as 1280 wide when the design was 1672.

**Fix, four parts:**
1. `#frame { flex: none }` in the template.
2. `render.mjs` sets a large viewport *before* measuring the frame, so a
   shrinkable frame reports its true width.
3. `render.mjs` reads the written PNG's IHDR (bytes 16..24) and exits non-zero
   if it does not match the frame.
4. `measure.py` refuses to diff two images of different sizes.

**Why it went unnoticed:** a clipped screenshot is a perfectly valid PNG. 16% of
the design was never rendered and the diff table looked healthy.

---

## 13. Measurement bands are not evidence

Not a code bug — a reasoning one, and it cost time three separate times.

- A band starting at `x0=350` **cannot report anything left of 350**. It clamps,
  and you chase a phantom layout error.
- A bright background under a text band blows past the threshold, so the band
  measures sky, not glyphs. Swapping a photo made a headline's width delta jump
  from 0 to +72 with **no CSS change at all**.
- Serif descenders and tight leading merge lines into one blob at small
  row-gaps. `h=109` for a 52px line-height is two lines merged, not a bug.

**Rule:** when a delta is large and surprising, verify the band before changing
the build. Widen it, raise the threshold, or measure that element in a fixed
window — then re-read.
