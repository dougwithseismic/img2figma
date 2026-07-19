# img2figma — Figma plugin

Builds a Figma scene from a `scene.json` produced by the
[img2figma pipeline](../README.md). Three files, no build step, no dependencies.

```
manifest.json   plugin manifest
code.js         the builder (runs in Figma's sandbox)
ui.html         the drop zone
```

## Install (development)

You need the **Figma desktop app** — plugin development isn't available in the
browser.

1. `Menu → Plugins → Development → Import plugin from manifest…`
2. Choose `plugin/manifest.json`
3. Open any file, then `Plugins → Development → img2figma`
4. Drop a `scene.json` onto the drop zone

The frame builds at your viewport centre and gets selected. The panel logs what
it did — components created, auto-layout frames kept or demoted, fonts
substituted.

**Install your design's fonts first.** Figma only reads installed system fonts
and only scans them at launch, so install, then restart Figma. If a font is
missing the plugin substitutes Inter, pins the measured geometry so auto-layout
doesn't drift, and tells you which families it swapped.

## What it builds

- **Auto-layout frames**, using propose-then-verify: build as auto-layout, check
  every child against the browser-measured position, demote to absolute if it
  disagrees by more than 1.5px.
- **Intrinsic sizing** — HUG where the source box was genuinely content-derived.
- **Editable text** with real font, size, tracking, leading, alignment and
  `textCase` (so the source casing stays editable).
- **True vectors** via `createNodeFromSvg`, with `currentColor` resolved (Figma's
  importer throws on it).
- **Per-side strokes**, so a `border-left`-only divider stays one rule.
- **Components and instances** from `data-component` / `data-variant`, with
  text, image and colour overrides.
- **Image fills** from base64 embedded in the scene file.

## Privacy

Runs entirely offline. `networkAccess` is `["none"]`. The scene file is chosen
from disk by you and parsed in the plugin UI; nothing is uploaded, and the
plugin makes no network requests of any kind.

## Publishing to the Figma Community

Not required — importing from source is the intended install, and it has the
advantage that you can read the whole builder before you run it. If you do want
it listed, publishing is a manual flow in the desktop app with no API or CLI:

1. `Plugins → Development → img2figma → Publish…`
2. Figma assigns the canonical plugin `id` and writes it into `manifest.json`.
   The `id` in this repo is a local-dev placeholder.
3. Supply the cover art, description and tags. Figma states the exact cover
   dimensions it wants in the publish dialog — use that, not a guess.
   `docs/plugin-cover.jpg` in this repo is a starting point.
4. Submit for review.

If you publish it, commit the `id` Figma assigns so collaborators build against
the same plugin.
