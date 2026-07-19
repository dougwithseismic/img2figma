// DOM -> Figma scene JSON.
//
// Renders index.html in Chromium, walks the tree from #frame, and reads every
// value off getComputedStyle rather than inferring it from pixels. Layout that
// is already flex becomes a real Figma auto-layout frame; everything else
// becomes an absolutely-positioned child. SVG <img>s are inlined so the plugin
// can build true vector nodes; raster <img>s ship as base64 image fills.
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, resolve, extname } from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(resolve(root, "out"), { recursive: true });

// Optional per-section IO: extract.mjs [input.html] [output.json]
const IN = process.argv[2] || "index.html";
const OUT = process.argv[3] || "plugin/scene.json";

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

// Fit the viewport to the frame before measuring. A fixed-size frame lays out
// the same either way, but anything sized in vw/% or relying on the viewport
// would measure wrong in a viewport narrower than the design.
const frameBox = await page.evaluate(() => {
  const r = document.querySelector("#frame").getBoundingClientRect();
  return { w: Math.ceil(r.width), h: Math.ceil(r.height) };
});
await page.setViewportSize({ width: frameBox.w + 80, height: frameBox.h + 80 });
await page.waitForTimeout(300);

const scene = await page.evaluate(() => {
  const ROOT = document.querySelector("#frame");

  // ── Pass 1: probe intrinsic sizing ──────────────────────────────────────
  // Figma's HUG/FILL cannot be read off computed styles — `width: 200px` and a
  // content-derived 200px are identical there. So probe it: force max-content
  // and see whether the box actually changes. Runs as its own pass and restores
  // every mutation before geometry is measured, because resizing one element
  // reflows its siblings.
  const hug = new Map();
  const probeAll = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "flex" || cs.display === "inline-flex") {
      const r0 = el.getBoundingClientRect();
      const pw = el.style.width;
      const ph = el.style.height;
      el.style.width = "max-content";
      const wHug = Math.abs(el.getBoundingClientRect().width - r0.width) < 1.5;
      el.style.width = pw;
      el.style.height = "max-content";
      const hHug = Math.abs(el.getBoundingClientRect().height - r0.height) < 1.5;
      el.style.height = ph;
      hug.set(el, { h: wHug, v: hHug });
    }
    for (const k of el.children) probeAll(k);
  };
  probeAll(ROOT);

  const origin = ROOT.getBoundingClientRect();

  const px = (v) => (v && v.endsWith("px") ? parseFloat(v) : 0);

  // "rgb(1, 2, 3)" / "rgba(1, 2, 3, 0.5)" -> {r,g,b,a} in 0..1
  const parseColor = (s) => {
    const m = String(s).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(",").map((n) => parseFloat(n.trim()));
    return { r: p[0] / 255, g: p[1] / 255, b: p[2] / 255, a: p.length > 3 ? p[3] : 1 };
  };

  // Split a gradient's argument list on top-level commas only, so that the
  // commas inside rgba(...) don't tear a colour stop in half.
  const splitTop = (s) => {
    const out = [];
    let depth = 0;
    let cur = "";
    for (const ch of s) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) {
        out.push(cur.trim());
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  const parseStops = (parts) => {
    const stops = [];
    parts.forEach((p, i) => {
      const c = parseColor(p);
      if (!c) return;
      const pos = p.match(/([\d.]+)%/);
      stops.push({
        color: c,
        position: pos ? parseFloat(pos[1]) / 100 : null,
        _i: i,
      });
    });
    // Fill in any stop that didn't carry an explicit percentage.
    const n = stops.length;
    stops.forEach((s, i) => {
      if (s.position === null) s.position = n === 1 ? 0 : i / (n - 1);
    });
    return stops.map(({ color, position }) => ({ color, position }));
  };

  // CSS gradients -> Figma paints. Figma expresses gradient geometry as a
  // 2x3 transform over the node's unit square.
  const parseGradient = (bg) => {
    const lin = bg.match(/linear-gradient\(([\s\S]+)\)$/);
    const rad = bg.match(/radial-gradient\(([\s\S]+)\)$/);

    if (lin) {
      const parts = splitTop(lin[1]);
      let deg = 180;
      if (/^[\d.]+deg/.test(parts[0])) deg = parseFloat(parts[0]);
      else if (/^to /.test(parts[0])) {
        const dir = parts[0].replace("to ", "").trim();
        deg = { top: 0, right: 90, bottom: 180, left: 270 }[dir] ?? 180;
      }
      const stops = parseStops(/^([\d.]+deg|to )/.test(parts[0]) ? parts.slice(1) : parts);
      if (stops.length < 2) return null;
      // CSS 0deg points up and rotates clockwise; convert to a unit vector.
      const rad_ = ((deg - 90) * Math.PI) / 180;
      const dx = Math.cos(rad_);
      const dy = Math.sin(rad_);
      return {
        type: "GRADIENT_LINEAR",
        gradientStops: stops,
        gradientTransform: [
          [dx, dy, 0.5 - (dx + dy) / 2],
          [-dy, dx, 0.5 - (dx - dy) / 2],
        ],
      };
    }

    if (rad) {
      const parts = splitTop(rad[1]);
      const head = /at |ellipse|circle|closest|farthest|^[\d.]+%/.test(parts[0]) ? parts[0] : null;
      const stops = parseStops(head ? parts.slice(1) : parts);
      if (stops.length < 2) return null;
      // Centre + radii, defaulting to a centred ellipse filling the box.
      let cx = 0.5;
      let cy = 0.5;
      let rx = 0.5;
      let ry = 0.5;
      if (head) {
        const at = head.match(/at\s+([\d.]+)%\s+([\d.]+)%/);
        if (at) {
          cx = parseFloat(at[1]) / 100;
          cy = parseFloat(at[2]) / 100;
        }
        const size = head.match(/(?:ellipse\s+)?([\d.]+)%\s+([\d.]+)%\s+at/);
        if (size) {
          rx = parseFloat(size[1]) / 100;
          ry = parseFloat(size[2]) / 100;
        }
      }
      return {
        type: "GRADIENT_RADIAL",
        gradientStops: stops,
        gradientTransform: [
          [rx * 2, 0, cx - rx],
          [0, ry * 2, cy - ry],
        ],
      };
    }
    return null;
  };

  const walk = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return null;

    const r = el.getBoundingClientRect();
    const node = {
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      // el.className is an SVGAnimatedString on SVG elements, not a string.
      name: el.id || el.getAttribute("class") || el.tagName.toLowerCase(),
      x: Math.round((r.left - origin.left) * 100) / 100,
      y: Math.round((r.top - origin.top) * 100) / 100,
      w: Math.round(r.width * 100) / 100,
      h: Math.round(r.height * 100) / 100,
      opacity: parseFloat(cs.opacity),
      // Out-of-flow children must become layoutPositioning:'ABSOLUTE' inside an
      // auto-layout parent, or Figma will re-flow them into the stack.
      cssPosition: cs.position,
      // Figma has no margin:auto. A trailing auto margin is the idiom for
      // "push to the far end", which maps onto SPACE_BETWEEN.
      autoMarginLeft: cs.marginLeft === "auto",
      // data-component / data-variant drive real Figma components: the first
      // element seen with a given key becomes the main, every later one an
      // instance of it, with text and image differences applied as overrides.
      component: el.dataset.component || null,
      variant: el.dataset.variant || null,
      children: [],
    };

    // ── Images: SVG inlined for vector, raster referenced for image fill ──
    if (el.tagName === "IMG") {
      node.type = "IMAGE";
      node.src = el.getAttribute("src");
      node.objectFit = cs.objectFit;
      // Intrinsic size, so the extractor can catch a box that silently
      // distorts the asset (object-fit:fill into a mismatched aspect).
      node.naturalWidth = el.naturalWidth || null;
      node.naturalHeight = el.naturalHeight || null;
      // A transform is used for the reflection; carry the flip through.
      node.flipY = cs.transform.includes("matrix") && cs.transform.includes("-1");
      return node;
    }

    if (el.tagName === "SVG" || el.tagName === "svg") {
      node.type = "SVG";
      // Figma's SVG importer does not resolve `currentColor` and throws on it,
      // so bake the inherited colour in before handing the markup over.
      node.svg = el.outerHTML.replace(/currentColor/g, cs.color);
      return node;
    }

    // ── Leaf text ──────────────────────────────────────────────────────
    // A block broken with <br> is still one run of copy. Without this it fails
    // the "no children" test, becomes a FRAME of empty <br> frames, and the
    // text is dropped silently — it still has a valid position, so a
    // geometry-only check will not catch it.
    const kids = Array.from(el.children);
    const onlyBreaks = kids.length > 0 && kids.every((k) => k.tagName === "BR");
    const ownText = el.textContent.trim();

    // Typography carried by an element, reused whether it becomes a bare TEXT
    // node or a TEXT child inside a decorated box.
    const typography = () => ({
      fontSize: px(cs.fontSize),
      fontWeight: parseInt(cs.fontWeight, 10) || 400,
      fontFamily: cs.fontFamily.split(",")[0].replace(/["']/g, "").trim(),
      letterSpacing: px(cs.letterSpacing),
      lineHeight: cs.lineHeight === "normal" ? null : px(cs.lineHeight),
      textTransform: cs.textTransform,
      textAlign: cs.textAlign,
      color: parseColor(cs.color),
    });

    if ((kids.length === 0 || onlyBreaks) && ownText) {
      // white-space: pre keeps authored newlines, which is what we want in
      // Figma too — one TextNode per copy block, not one per visual line.
      const characters = onlyBreaks
        ? Array.from(el.childNodes)
            .map((n) => (n.nodeName === "BR" ? "\n" : n.textContent))
            .join("")
            .replace(/[ \t]*\n[ \t]*/g, "\n")
            .trim()
        : cs.whiteSpace.startsWith("pre")
          ? el.textContent.replace(/^\n/, "")
          : ownText;

      // A Figma TextNode carries no background, border or radius. An element
      // that is BOTH a text leaf AND a decorated box (a pill, a bordered nav
      // cell, a button) therefore loses its box entirely if emitted as bare
      // text. Emit those as a FRAME with a TEXT child instead.
      const bgSolid = parseColor(cs.backgroundColor);
      const hasBox =
        (bgSolid && bgSolid.a > 0) ||
        (cs.backgroundImage && cs.backgroundImage !== "none") ||
        px(cs.borderTopWidth) > 0 ||
        px(cs.borderLeftWidth) > 0 ||
        px(cs.borderRightWidth) > 0 ||
        px(cs.borderBottomWidth) > 0;

      if (!hasBox) {
        node.type = "TEXT";
        node.children = [];
        node.characters = characters;
        Object.assign(node, typography());
        // Size to the *ink* box, not the element box. A centred full-width
        // block has a correct element box while its glyphs sit hundreds of px
        // away — so an element-box comparison reports a perfect match on text
        // that is visibly in the wrong place. The ink box makes the geometry
        // check mean what it claims to mean.
        const ir = document.createRange();
        ir.selectNodeContents(el);
        const ib = ir.getBoundingClientRect();
        if (ib.width > 0 && ib.height > 0) {
          node.x = Math.round((ib.left - origin.left) * 100) / 100;
          node.y = Math.round((ib.top - origin.top) * 100) / 100;
          node.w = Math.round(ib.width * 100) / 100;
          node.h = Math.round(ib.height * 100) / 100;
        }
        return node;
      }

      // Measure the text run itself so the child lands where the browser put
      // it, rather than relying on Figma to re-align inside the box.
      const range = document.createRange();
      range.selectNodeContents(el);
      const tr = range.getBoundingClientRect();
      node._textChild = {
        tag: "#text",
        id: null,
        name: `${node.name}-label`,
        type: "TEXT",
        x: Math.round((tr.left - origin.left) * 100) / 100,
        y: Math.round((tr.top - origin.top) * 100) / 100,
        w: Math.round(tr.width * 100) / 100,
        h: Math.round(tr.height * 100) / 100,
        opacity: 1,
        cssPosition: "static",
        characters,
        ...typography(),
        children: [],
      };
    }

    // ── Container ──────────────────────────────────────────────────────
    node.type = "FRAME";
    const bg = cs.backgroundImage;
    const solid = parseColor(cs.backgroundColor);
    node.fills = [];
    if (solid && solid.a > 0) node.fills.push({ type: "SOLID", color: solid });
    if (bg && bg !== "none") {
      const g = parseGradient(bg);
      if (g) node.fills.push(g);
      else node.unsupportedBackground = bg.slice(0, 120);
    }

    // Borders are per-side in CSS. Reading only borderTopWidth silently drops
    // every left/right/bottom-only rule — nav dividers, section underlines,
    // table lines. Figma supports individual stroke weights, so carry all four.
    const sides = {
      top: [px(cs.borderTopWidth), parseColor(cs.borderTopColor)],
      right: [px(cs.borderRightWidth), parseColor(cs.borderRightColor)],
      bottom: [px(cs.borderBottomWidth), parseColor(cs.borderBottomColor)],
      left: [px(cs.borderLeftWidth), parseColor(cs.borderLeftColor)],
    };
    const present = Object.values(sides).filter(([w, c]) => w > 0 && c && c.a > 0);
    if (present.length) {
      node.stroke = {
        color: present[0][1],
        weight: present[0][0],
        sides: {
          top: sides.top[0],
          right: sides.right[0],
          bottom: sides.bottom[0],
          left: sides.left[0],
        },
      };
    }

    const radius = cs.borderRadius;
    node.cornerRadius = radius.includes("%")
      ? Math.min(node.w, node.h) / 2
      : px(radius.split(" ")[0]);

    node.clipsContent = cs.overflow === "hidden";

    // Flex containers become real auto-layout frames.
    if (cs.display === "flex" || cs.display === "inline-flex") {
      const col = cs.flexDirection.startsWith("column");
      node.layoutMode = col ? "VERTICAL" : "HORIZONTAL";
      node.itemSpacing = px(cs.gap) || px(col ? cs.rowGap : cs.columnGap) || 0;
      node.padding = {
        top: px(cs.paddingTop),
        right: px(cs.paddingRight),
        bottom: px(cs.paddingBottom),
        left: px(cs.paddingLeft),
      };
      const mainMap = {
        "flex-start": "MIN",
        "flex-end": "MAX",
        center: "CENTER",
        "space-between": "SPACE_BETWEEN",
      };
      const crossMap = { "flex-start": "MIN", "flex-end": "MAX", center: "CENTER" };
      node.primaryAxisAlignItems = mainMap[cs.justifyContent] || "MIN";
      node.counterAxisAlignItems = crossMap[cs.alignItems] || "MIN";
      // HUG where the box is genuinely content-derived, so the frame keeps
      // hugging when a designer edits the label — a fixed width would not.
      const hg = hug.get(el) || { h: false, v: false };
      node.sizingH = hg.h ? "HUG" : "FIXED";
      node.sizingV = hg.v ? "HUG" : "FIXED";
    } else {
      node.layoutMode = "NONE";
    }
    // A flex item that grows should FILL its parent rather than sit at a
    // frozen width.
    node.flexGrow = parseFloat(cs.flexGrow) || 0;

    // A decorated text leaf: the box is this frame, the copy is its one child.
    // Its childNodes are only text (and <br>), already folded into _textChild.
    if (node._textChild) {
      node.children.push(node._textChild);
      delete node._textChild;
      node.layoutMode = "NONE";
      return node;
    }

    // Walk childNodes, not children: an element can mix bare text with
    // element children (e.g. a nav label followed by a caret <svg>). Iterating
    // `children` alone silently drops that text — it has no element to hang
    // off, so nothing in a geometry check ever notices.
    for (const cn of el.childNodes) {
      if (cn.nodeType === Node.TEXT_NODE) {
        if (!cn.textContent.trim()) continue;
        // A Range gives the bare text run a real box to position from.
        const range = document.createRange();
        range.selectNodeContents(cn);
        const tr = range.getBoundingClientRect();
        node.children.push({
          tag: "#text",
          id: null,
          name: `${node.name}-text`,
          type: "TEXT",
          x: Math.round((tr.left - origin.left) * 100) / 100,
          y: Math.round((tr.top - origin.top) * 100) / 100,
          w: Math.round(tr.width * 100) / 100,
          h: Math.round(tr.height * 100) / 100,
          opacity: 1,
          cssPosition: "static",
          characters: cn.textContent.trim(),
          fontSize: px(cs.fontSize),
          fontWeight: parseInt(cs.fontWeight, 10) || 400,
          fontFamily: cs.fontFamily.split(",")[0].replace(/["']/g, "").trim(),
          letterSpacing: px(cs.letterSpacing),
          lineHeight: cs.lineHeight === "normal" ? null : px(cs.lineHeight),
          textTransform: cs.textTransform,
          textAlign: cs.textAlign,
          color: parseColor(cs.color),
          children: [],
        });
      } else if (cn.nodeType === Node.ELEMENT_NODE) {
        const c = walk(cn);
        if (c) {
          // Capture the CSS stacking hint before ordering below.
          const ccs = getComputedStyle(cn);
          c._z = ccs.zIndex === "auto" ? 0 : parseInt(ccs.zIndex, 10) || 0;
          node.children.push(c);
        }
      }
    }

    // Figma paints children in array order — later is on top. CSS paints by
    // z-index first, then DOM order. Without this, a badge with `z-index: 1`
    // that should sit over its pill ends up buried underneath it.
    node.children.forEach((c, i) => {
      c._i = i;
    });
    node.children.sort((a, b) => (a._z || 0) - (b._z || 0) || a._i - b._i);
    node.children.forEach((c) => {
      delete c._z;
      delete c._i;
    });
    return node;
  };

  return walk(ROOT);
});

await browser.close();

// Inline referenced assets so the plugin needs nothing but this one file.
const assets = {};
const collect = (n) => {
  if (n.type === "IMAGE" && n.src && !assets[n.src]) {
    const p = resolve(root, n.src);
    const buf = readFileSync(p);
    assets[n.src] =
      extname(n.src) === ".svg"
        ? { kind: "svg", data: buf.toString("utf8") }
        : { kind: "raster", data: buf.toString("base64") };
  }
  (n.children || []).forEach(collect);
};
collect(scene);

const out = { version: 1, frame: scene, assets };
writeFileSync(resolve(root, OUT), JSON.stringify(out));

// Report anything the converter could not express, rather than dropping it silently.
// Text-loss check. Geometry comparison cannot catch a dropped string — the
// frame keeps its position and only the words go missing — so compare the
// page's visible text against everything captured as TEXT nodes.
const domText = await (async () => {
  const b2 = await chromium.launch();
  const p2 = await b2.newPage();
  await p2.goto(`file://${resolve(root, IN)}`);
  await p2.evaluate(() => document.fonts.ready);
  const t = await p2.evaluate(() => document.querySelector("#frame").innerText);
  await b2.close();
  return t;
})();

const norm = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
const captured = [];
const gather = (n) => {
  if (n.type === "TEXT") captured.push(n.characters);
  (n.children || []).forEach(gather);
};
gather(scene);
const capturedSet = norm(captured.join(" "));
const missing = norm(domText)
  .split(" ")
  .filter((w) => w.length > 1 && !capturedSet.includes(w));

const warn = [];
if (missing.length) {
  warn.push(`TEXT LOSS — ${missing.length} word(s) visible on the page but absent from the scene: ${missing.slice(0, 12).join(" ")}`);
}
const scan = (n) => {
  if (n.unsupportedBackground) warn.push(`${n.name}: unsupported background ${n.unsupportedBackground}`);
  // An image squeezed into a box of a different aspect ratio is a silent
  // visual bug — it renders without error and just looks subtly wrong.
  if (n.type === "IMAGE" && n.naturalWidth && n.h > 0) {
    const intrinsic = n.naturalWidth / n.naturalHeight;
    const box = n.w / n.h;
    const skew = Math.abs(intrinsic / box - 1) * 100;
    if (n.objectFit === "fill" && skew > 2) {
      warn.push(
        `${n.name}: object-fit:fill distorts by ${skew.toFixed(0)}% ` +
          `(asset ${intrinsic.toFixed(2)} vs box ${box.toFixed(2)}) — use contain, or resize the box`,
      );
    }
  }
  (n.children || []).forEach(scan);
};
scan(scene);

let count = 0;
const tally = (n) => {
  count++;
  (n.children || []).forEach(tally);
};
tally(scene);

console.log(`${OUT}: ${count} nodes, ${Object.keys(assets).length} assets`);
console.log(warn.length ? `warnings:\n  ${warn.join("\n  ")}` : "no warnings");
