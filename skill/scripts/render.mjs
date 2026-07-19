// Renders #frame to out/render.png at 1:1 so it can be diffed against the
// measured crop of the source image.
//
// The viewport is derived from the frame, never hardcoded: an element wider
// than the viewport gets silently CLIPPED by the screenshot, and because the
// output is still a valid PNG nothing downstream notices. The diff then
// reports convergence over a region that was never rendered at all.
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(resolve(root, "out"), { recursive: true });

// Optional per-section IO: render.mjs [input.html] [output.png]
const IN = process.argv[2] || "index.html";
const OUT = process.argv[3] || "out/render.png";

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1,
});
await page.goto(`file://${resolve(root, IN)}`);
// Go wide first. #frame is usually a flex item of <body>, and flex-shrink
// defaults to 1 — in a narrow viewport the frame is SQUASHED, not merely
// clipped, so measuring it there returns the viewport width, not the design.
await page.setViewportSize({ width: 3400, height: 2200 });
await page.evaluate(() => document.fonts.ready);

// Size the viewport to the frame before capturing.
const box = await page.evaluate(() => {
  const r = document.querySelector("#frame").getBoundingClientRect();
  return { w: Math.ceil(r.width), h: Math.ceil(r.height) };
});
await page.setViewportSize({ width: box.w + 80, height: box.h + 80 });
await page.waitForTimeout(300);

const out = resolve(root, OUT);
await page.locator("#frame").screenshot({ path: out });
await browser.close();

// Verify what actually landed on disk. PNG stores width/height as big-endian
// uint32 at bytes 16..24.
const buf = readFileSync(out);
const pw = buf.readUInt32BE(16);
const ph = buf.readUInt32BE(20);
if (Math.abs(pw - box.w) > 1 || Math.abs(ph - box.h) > 1) {
  console.error(
    `\n✗ RENDER CLIPPED — frame is ${box.w}x${box.h} but the PNG is ${pw}x${ph}.` +
      `\n  ${box.w - pw}px of width and ${box.h - ph}px of height were never rendered,` +
      `\n  so any diff over that region is meaningless.\n`,
  );
  process.exit(1);
}
console.log(`wrote ${OUT} (${pw}x${ph}, matches frame)`);
