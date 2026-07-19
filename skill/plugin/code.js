// img2figma — builds a Figma scene from DOM-measured JSON.
//
// Layout strategy is propose-then-verify: a flex container is built as a real
// auto-layout frame first, then every child's resulting position is compared
// against the position the browser actually laid out. If auto-layout disagrees
// by more than TOLERANCE, that frame is demoted to absolute positioning. This
// keeps auto-layout wherever it is genuinely faithful and never lets it
// silently move things (CSS has margin:auto, baseline alignment and flex-grow
// that Figma has no equivalent for).

const TOLERANCE = 1.5;

figma.showUI(__html__, { width: 380, height: 520 });

const log = (msg) => figma.ui.postMessage({ type: "log", msg });

// ── font handling ─────────────────────────────────────────────────────────
const WEIGHT_TO_STYLE = { 400: "Regular", 500: "Medium", 700: "Bold", 900: "Heavy" };
const fontCache = new Map();
const missingFonts = new Set();

// Returns { font, substituted }. `substituted` matters for layout: a text node
// sized by WIDTH_AND_HEIGHT takes its width from the font's own metrics, so if
// the real font is missing the box changes width and auto-layout drifts. In
// that case we pin the measured size instead of letting Figma recompute it.
async function resolveFont(family, weight) {
  const style = WEIGHT_TO_STYLE[weight] || "Regular";
  const key = `${family}|${style}`;
  if (fontCache.has(key)) return fontCache.get(key);

  // Webfont families are often shipped as one family per weight
  // ("Blender Pro Medium"/Regular) rather than one family with several styles
  // ("Blender Pro"/Medium), so try both namings before falling back.
  const candidates = [
    { family, style },
    { family: `${family} ${style}`, style: "Regular" },
    { family: `${family} ${style}`, style: "Bold" },
    { family, style: "Regular" },
    { family: "Inter", style },
    { family: "Inter", style: "Regular" },
  ];
  for (const f of candidates) {
    try {
      await figma.loadFontAsync(f);
      const substituted = f.family !== family;
      if (substituted) missingFonts.add(`${family} ${style}`);
      const res = { font: f, substituted };
      fontCache.set(key, res);
      return res;
    } catch (e) {
      /* try next */
    }
  }
  const fallback = { family: "Inter", style: "Regular" };
  await figma.loadFontAsync(fallback);
  missingFonts.add(`${family} ${style}`);
  const res = { font: fallback, substituted: true };
  fontCache.set(key, res);
  return res;
}

// ── paint helpers ─────────────────────────────────────────────────────────
const toPaint = (f) => {
  if (f.type === "SOLID") {
    return {
      type: "SOLID",
      color: { r: f.color.r, g: f.color.g, b: f.color.b },
      opacity: f.color.a,
    };
  }
  return {
    type: f.type,
    gradientTransform: f.gradientTransform,
    gradientStops: f.gradientStops.map((s) => ({
      position: s.position,
      color: { r: s.color.r, g: s.color.g, b: s.color.b, a: s.color.a },
    })),
  };
};

const b64ToBytes = (b64) => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = b64.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let p = 0;
  for (const ch of clean) {
    acc = (acc << 6) | chars.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[p++] = (acc >> bits) & 0xff;
    }
  }
  return out;
};

// ── components ────────────────────────────────────────────────────────────
// The first node carrying a given data-component/data-variant key is promoted
// to a COMPONENT; later ones become INSTANCEs of it with their differences
// applied as overrides. That is what turns a page of near-identical cards into
// an editable library instead of 27 hand-placed frames.
const mains = new Map();
const componentStats = [];

const compKey = (node) => (node.variant ? `${node.component}/${node.variant}` : node.component);

// Walk a spec tree and an instance's real nodes together, applying the
// differences that make each instance itself. Structure is assumed to match,
// because instances come from the same markup pattern; anything that does not
// line up is skipped rather than allowed to throw.
async function applyOverrides(mainSpec, instSpec, instNode, assets) {
  if (!mainSpec || !instSpec || !instNode) return;

  if (instSpec.type === "TEXT" && instNode.type === "TEXT") {
    if (instSpec.characters !== mainSpec.characters) {
      try {
        const { font } = await resolveFont(instSpec.fontFamily, instSpec.fontWeight);
        await figma.loadFontAsync(font);
        instNode.characters = instSpec.characters;
      } catch (e) {
        /* leave the main's text */
      }
    }
    // Colour can differ between instances too. Without this an instance
    // inherits the main's ink — dark text on a dark panel, invisible.
    const a = instSpec.color;
    const b = mainSpec.color;
    if (a && b && (a.r !== b.r || a.g !== b.g || a.b !== b.b || a.a !== b.a)) {
      try {
        instNode.fills = [{ type: "SOLID", color: { r: a.r, g: a.g, b: a.b }, opacity: a.a }];
      } catch (e) {
        /* keep the main's fill */
      }
    }
    return;
  }

  if (instSpec.type === "IMAGE" && instSpec.src !== mainSpec.src) {
    const asset = assets[instSpec.src];
    if (asset && asset.kind === "raster" && "fills" in instNode) {
      try {
        const img = figma.createImage(b64ToBytes(asset.data));
        instNode.fills = [
          { type: "IMAGE", scaleMode: instSpec.objectFit === "contain" ? "FIT" : "FILL", imageHash: img.hash },
        ];
      } catch (e) {
        /* keep the main's image */
      }
    }
    return;
  }

  const ms = mainSpec.children || [];
  const is = instSpec.children || [];
  const kids = instNode.children || [];
  for (let i = 0; i < Math.min(ms.length, is.length, kids.length); i++) {
    await applyOverrides(ms[i], is[i], kids[i], assets);
  }
}

// ── node construction ─────────────────────────────────────────────────────
async function build(node, assets) {
  // Instance path: reuse an existing main rather than rebuilding the subtree.
  if (node.component) {
    const key = compKey(node);
    const main = mains.get(key);
    if (main) {
      try {
        const inst = main.node.createInstance();
        inst.name = String(node.name);
        inst.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));
        await applyOverrides(main.spec, node, inst, assets);
        main.count++;
        return inst;
      } catch (e) {
        log(`  ⚠ ${key}: instance failed (${e.message}) — built as a plain frame`);
      }
    }
  }
  return buildNode(node, assets);
}

async function buildNode(node, assets) {
  if (node.type === "TEXT") {
    const t = figma.createText();
    const { font, substituted } = await resolveFont(node.fontFamily, node.fontWeight);
    t.fontName = font;
    t.characters = node.characters;
    t.fontSize = node.fontSize;
    if (node.letterSpacing) t.letterSpacing = { unit: "PIXELS", value: node.letterSpacing };
    if (node.lineHeight) t.lineHeight = { unit: "PIXELS", value: node.lineHeight };
    // Keep the source casing editable; render the visual casing via textCase.
    if (node.textTransform === "uppercase") t.textCase = "UPPER";
    else if (node.textTransform === "lowercase") t.textCase = "LOWER";
    // Figma defaults every TextNode to LEFT. A full-width centred block (the
    // common hero headline) lands hard against the left edge without this.
    const ALIGN = { center: "CENTER", right: "RIGHT", justify: "JUSTIFIED", left: "LEFT" };
    t.textAlignHorizontal = ALIGN[node.textAlign] || "LEFT";
    if (node.color) {
      t.fills = [
        {
          type: "SOLID",
          color: { r: node.color.r, g: node.color.g, b: node.color.b },
          opacity: node.color.a,
        },
      ];
    }
    if (substituted) {
      // Wrong font metrics would resize the box and drag auto-layout with it,
      // so hold the browser-measured geometry instead.
      t.textAutoResize = "NONE";
      t.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));
    } else {
      t.textAutoResize = "WIDTH_AND_HEIGHT";
    }
    t.name = String(node.name);
    return t;
  }

  if (node.type === "SVG") {
    // One unparseable glyph should not abort the whole import.
    try {
      const n = figma.createNodeFromSvg(node.svg);
      n.name = String(node.name);
      n.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));
      return n;
    } catch (e) {
      log(`  ⚠ ${node.name}: SVG failed (${e.message}) — placeholder inserted`);
      const r = figma.createRectangle();
      r.name = `${node.name} (svg failed)`;
      r.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));
      r.fills = [];
      return r;
    }
  }

  if (node.type === "IMAGE") {
    const asset = assets[node.src];
    if (asset && asset.kind === "svg") {
      // True vector, not a bitmap — this is what keeps the logo editable.
      const n = figma.createNodeFromSvg(asset.data);
      n.name = String(node.name);
      n.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));
      return n;
    }
    const r = figma.createRectangle();
    r.name = String(node.name);
    r.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));
    if (asset) {
      const img = figma.createImage(b64ToBytes(asset.data));
      const fill = {
        type: "IMAGE",
        scaleMode: node.objectFit === "contain" ? "FIT" : "FILL",
        imageHash: img.hash,
      };
      if (node.flipY) {
        fill.scaleMode = "CROP";
        fill.imageTransform = [
          [1, 0, 0],
          [0, -1, 1],
        ];
      }
      r.fills = [fill];
    }
    return r;
  }

  // FRAME
  const f = figma.createFrame();
  f.name = String(node.name);
  f.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));
  f.fills = (node.fills || []).map(toPaint);
  f.clipsContent = !!node.clipsContent;
  if (node.cornerRadius) f.cornerRadius = node.cornerRadius;
  if (node.stroke) {
    f.strokes = [
      {
        type: "SOLID",
        color: { r: node.stroke.color.r, g: node.stroke.color.g, b: node.stroke.color.b },
        opacity: node.stroke.color.a,
      },
    ];
    f.strokeWeight = node.stroke.weight;
    f.strokeAlign = "INSIDE";
    // Per-side weights, so a border-left-only nav divider stays a single rule
    // instead of becoming a box around the whole cell.
    const s = node.stroke.sides;
    if (s) {
      try {
        f.strokeTopWeight = s.top;
        f.strokeRightWeight = s.right;
        f.strokeBottomWeight = s.bottom;
        f.strokeLeftWeight = s.left;
      } catch (e) {
        /* older API: uniform weight already set above */
      }
    }
  }

  const children = [];
  for (const c of node.children || []) {
    const built = await build(c, assets);
    f.appendChild(built);
    children.push({ spec: c, node: built });
  }

  // ── propose: try auto-layout ───────────────────────────────────────────
  let usedAutoLayout = false;
  const inFlow = children.filter((c) => c.spec.cssPosition !== "absolute");

  if (node.layoutMode && node.layoutMode !== "NONE" && inFlow.length > 0) {
    f.layoutMode = node.layoutMode;
    f.itemSpacing = node.itemSpacing || 0;
    if (node.padding) {
      f.paddingTop = node.padding.top;
      f.paddingRight = node.padding.right;
      f.paddingBottom = node.padding.bottom;
      f.paddingLeft = node.padding.left;
    }
    f.primaryAxisSizingMode = "FIXED";
    f.counterAxisSizingMode = "FIXED";
    f.primaryAxisAlignItems = node.primaryAxisAlignItems || "MIN";
    f.counterAxisAlignItems = node.counterAxisAlignItems || "MIN";
    f.resize(Math.max(node.w, 0.01), Math.max(node.h, 0.01));

    // Intrinsic sizing. Applied after resize so HUG derives from real content,
    // and only kept if the geometry check below still passes.
    try {
      if (node.sizingH === "HUG") f.layoutSizingHorizontal = "HUG";
      if (node.sizingV === "HUG") f.layoutSizingVertical = "HUG";
    } catch (e) {
      /* not an auto-layout frame, or older API */
    }
    for (const c of inFlow) {
      if (c.spec.flexGrow > 0) {
        try {
          c.node.layoutSizingHorizontal =
            node.layoutMode === "HORIZONTAL" ? "FILL" : c.node.layoutSizingHorizontal;
          c.node.layoutSizingVertical =
            node.layoutMode === "VERTICAL" ? "FILL" : c.node.layoutSizingVertical;
        } catch (e) {
          /* child cannot fill in this context */
        }
      }
    }

    for (const c of children) {
      if (c.spec.cssPosition === "absolute") {
        try {
          c.node.layoutPositioning = "ABSOLUTE";
          c.node.x = c.spec.x - node.x;
          c.node.y = c.spec.y - node.y;
        } catch (e) {
          /* not supported on this node type */
        }
      }
    }

    // ── verify: did auto-layout put things where the browser did? ────────
    let worst = 0;
    for (const c of inFlow) {
      const wantX = c.spec.x - node.x;
      const wantY = c.spec.y - node.y;
      worst = Math.max(worst, Math.abs(c.node.x - wantX), Math.abs(c.node.y - wantY));
    }

    if (worst <= TOLERANCE) {
      usedAutoLayout = true;
    } else {
      // Try SPACE_BETWEEN before giving up — margin:auto and justify tricks
      // are the single most common reason the first proposal misses.
      f.primaryAxisAlignItems = "SPACE_BETWEEN";
      let worst2 = 0;
      for (const c of inFlow) {
        const wantX = c.spec.x - node.x;
        const wantY = c.spec.y - node.y;
        worst2 = Math.max(worst2, Math.abs(c.node.x - wantX), Math.abs(c.node.y - wantY));
      }
      if (worst2 <= TOLERANCE) {
        usedAutoLayout = true;
        log(`  ${node.name}: auto-layout via SPACE_BETWEEN`);
      } else {
        f.layoutMode = "NONE";
        log(`  ${node.name}: auto-layout off by ${worst.toFixed(1)}px → absolute`);
      }
    }
  }

  // ── fall back: explicit positions ──────────────────────────────────────
  if (!usedAutoLayout) {
    f.layoutMode = "NONE";
    for (const c of children) {
      c.node.x = c.spec.x - node.x;
      c.node.y = c.spec.y - node.y;
    }
  }

  if (node.opacity !== undefined && node.opacity < 1) f.opacity = node.opacity;

  // First of its kind: promote to a COMPONENT so every later sibling can be an
  // instance of it. The main stays in place in the layout — it is still the
  // real first card, it just becomes the thing the others inherit from.
  if (node.component && !mains.has(compKey(node))) {
    try {
      const comp = figma.createComponentFromNode(f);
      comp.name = compKey(node);
      mains.set(compKey(node), { node: comp, spec: node, count: 1 });
      componentStats.push(compKey(node));
      return comp;
    } catch (e) {
      log(`  ⚠ ${compKey(node)}: could not create component (${e.message})`);
    }
  }
  return f;
}

figma.ui.onmessage = async (msg) => {
  if (msg.type !== "import") return;
  try {
    const scene = msg.scene;
    missingFonts.clear();
    mains.clear();
    componentStats.length = 0;
    log("building…");

    const root = await build(scene.frame, scene.assets);
    root.x = figma.viewport.center.x - scene.frame.w / 2;
    root.y = figma.viewport.center.y - scene.frame.h / 2;
    figma.currentPage.appendChild(root);
    figma.viewport.scrollAndZoomIntoView([root]);
    figma.currentPage.selection = [root];

    if (mains.size) {
      const parts = [];
      for (const [k, v] of mains) parts.push(`${k} x${v.count}`);
      log(`components: ${parts.join(", ")}`);
    }
    if (missingFonts.size) {
      log(`⚠ substituted Inter for: ${Array.from(missingFonts).join(", ")}`);
      log("  install Blender Pro locally and re-run for correct type");
    }
    log("done ✓");
    figma.notify("Imported");
  } catch (e) {
    log(`✗ ${e.message}`);
    console.error(e);
  }
};
