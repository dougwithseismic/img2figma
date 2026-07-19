// Combine per-section scenes into one importable scene.json.
//
//   node src/merge.mjs out/scene-01.json out/scene-02.json ... -> plugin/scene.json
//   node src/merge.mjs                    (globs out/scene-*.json in order)
//
// Sections are built and verified independently so no single frame has to be
// held in one go, then stacked here into a page frame using vertical
// auto-layout — which is also how a designer would organise a long page.
// Assets are deduplicated: a logo appearing in four sections is embedded once.
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let files = process.argv.slice(2);
if (!files.length) {
  files = readdirSync(resolve(root, "out"))
    .filter((f) => /^scene-\d+\.json$/.test(f))
    .sort()
    .map((f) => resolve(root, "out", f));
}
if (!files.length) {
  console.error("no section scenes found (expected out/scene-NN.json)");
  process.exit(1);
}

const assets = {};
const sections = [];
let width = 0;
let height = 0;
let dupes = 0;

for (const f of files) {
  const s = JSON.parse(readFileSync(f, "utf8"));
  for (const [k, v] of Object.entries(s.assets || {})) {
    if (assets[k]) dupes++;
    else assets[k] = v;
  }
  const frame = s.frame;
  frame.name = frame.name === "frame" ? `section-${sections.length + 1}` : frame.name;
  // Inside a vertical auto-layout parent the child's own x/y are ignored.
  frame.x = 0;
  frame.y = height;
  width = Math.max(width, frame.w);
  height += frame.h;
  sections.push(frame);
  console.log(`  + ${frame.name.padEnd(22)} ${frame.w}x${frame.h}`);
}

const page = {
  tag: "div",
  id: "page",
  name: "page",
  type: "FRAME",
  x: 0,
  y: 0,
  w: width,
  h: height,
  opacity: 1,
  cssPosition: "static",
  fills: [],
  clipsContent: true,
  layoutMode: "VERTICAL",
  itemSpacing: 0,
  padding: { top: 0, right: 0, bottom: 0, left: 0 },
  primaryAxisAlignItems: "MIN",
  counterAxisAlignItems: "MIN",
  sizingH: "FIXED",
  sizingV: "FIXED",
  children: sections,
};

writeFileSync(resolve(root, "plugin/scene.json"), JSON.stringify({ version: 1, frame: page, assets }));

const mb = (JSON.stringify(assets).length / 1e6).toFixed(1);
console.log(`\nmerged ${sections.length} sections -> ${width}x${height}`);
console.log(`assets: ${Object.keys(assets).length} unique (${dupes} duplicate refs collapsed), ~${mb} MB`);
if (+mb > 8) {
  console.log("⚠ heavy payload — downscale placed photos to ~2x their display size");
}
