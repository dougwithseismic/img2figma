// Mock Figma API harness. Runs plugin/code.js against a solver that reproduces
// Figma's auto-layout positioning, so the propose-then-verify decisions can be
// checked without opening Figma. Reports, per container, whether auto-layout
// was kept and how far every node lands from its browser-measured position.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scene = JSON.parse(readFileSync(resolve(root, "plugin/scene.json"), "utf8"));

let idc = 0;

class Node {
  constructor(type) {
    this.id = `${type}:${idc++}`;
    this.type = type;
    this.name = "";
    this.x = 0;
    this.y = 0;
    this.width = 0;
    this.height = 0;
    this.opacity = 1;
    this.parent = null;
    this.layoutPositioning = "AUTO";
  }
  resize(w, h) {
    this.width = w;
    this.height = h;
    if (this.parent) this.parent.layout();
  }
}

// Properties that re-flow the frame when assigned, matching Figma: setting
// layoutMode (or spacing/padding/alignment) immediately repositions children.
const REFLOW_PROPS = [
  "layoutMode",
  "itemSpacing",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "primaryAxisAlignItems",
  "counterAxisAlignItems",
  "primaryAxisSizingMode",
  "counterAxisSizingMode",
  "layoutSizingHorizontal",
  "layoutSizingVertical",
];

class Frame extends Node {
  constructor() {
    super("FRAME");
    this.children = [];
    this.fills = [];
    this.strokes = [];
    const store = {
      layoutMode: "NONE",
      itemSpacing: 0,
      paddingTop: 0,
      paddingRight: 0,
      paddingBottom: 0,
      paddingLeft: 0,
      primaryAxisAlignItems: "MIN",
      counterAxisAlignItems: "MIN",
      primaryAxisSizingMode: "AUTO",
      counterAxisSizingMode: "AUTO",
    };
    for (const p of REFLOW_PROPS) {
      Object.defineProperty(this, p, {
        get: () => store[p],
        set: (v) => {
          store[p] = v;
          this.layout();
        },
        enumerable: true,
      });
    }
  }
  appendChild(c) {
    if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c);
    c.parent = this;
    this.children.push(c);
    this.layout();
  }
  // Mirrors Figma's auto-layout placement closely enough to verify against.
  layout() {
    if (this.layoutMode !== "HORIZONTAL" && this.layoutMode !== "VERTICAL") return;
    const horiz = this.layoutMode === "HORIZONTAL";
    const flow = this.children.filter((c) => c.layoutPositioning !== "ABSOLUTE");
    if (!flow.length) return;

    // HUG: the frame takes its size from its content, so resolve that before
    // placing anything. Without modelling this, the check cannot tell whether
    // HUG was safe to apply.
    if (this.layoutSizingHorizontal === "HUG" || this.layoutSizingVertical === "HUG") {
      const along = flow.reduce((a, c) => a + (horiz ? c.width : c.height), 0) +
        this.itemSpacing * (flow.length - 1);
      const across = Math.max(...flow.map((c) => (horiz ? c.height : c.width)));
      const w = horiz
        ? along + this.paddingLeft + this.paddingRight
        : across + this.paddingLeft + this.paddingRight;
      const h = horiz
        ? across + this.paddingTop + this.paddingBottom
        : along + this.paddingTop + this.paddingBottom;
      if (this.layoutSizingHorizontal === "HUG") this.width = w;
      if (this.layoutSizingVertical === "HUG") this.height = h;
    }

    const padStart = horiz ? this.paddingLeft : this.paddingTop;
    const padEnd = horiz ? this.paddingRight : this.paddingBottom;
    const padCross = horiz ? this.paddingTop : this.paddingLeft;
    const padCrossEnd = horiz ? this.paddingBottom : this.paddingRight;
    const inner = (horiz ? this.width : this.height) - padStart - padEnd;
    const crossInner = (horiz ? this.height : this.width) - padCross - padCrossEnd;

    const sizes = flow.map((c) => (horiz ? c.width : c.height));
    const total = sizes.reduce((a, b) => a + b, 0);

    let gap = this.itemSpacing;
    let cursor = padStart;
    if (this.primaryAxisAlignItems === "SPACE_BETWEEN") {
      gap = flow.length > 1 ? (inner - total) / (flow.length - 1) : 0;
    } else if (this.primaryAxisAlignItems === "CENTER") {
      cursor = padStart + (inner - (total + gap * (flow.length - 1))) / 2;
    } else if (this.primaryAxisAlignItems === "MAX") {
      cursor = padStart + inner - (total + gap * (flow.length - 1));
    }

    for (const c of flow) {
      const main = cursor;
      const csz = horiz ? c.height : c.width;
      let cross = padCross;
      if (this.counterAxisAlignItems === "CENTER") cross = padCross + (crossInner - csz) / 2;
      else if (this.counterAxisAlignItems === "MAX") cross = padCross + crossInner - csz;
      if (horiz) {
        c.x = main;
        c.y = cross;
      } else {
        c.y = main;
        c.x = cross;
      }
      cursor += (horiz ? c.width : c.height) + gap;
    }
  }
}

class Text extends Node {
  constructor() {
    super("TEXT");
    this._chars = "";
    this.fills = [];
  }
  set characters(v) {
    this._chars = v;
  }
  get characters() {
    return this._chars;
  }
}

const logs = [];
const figma = {
  showUI() {},
  notify() {},
  ui: {
    postMessage: (m) => {
      if (m.type === "log") logs.push(m.msg);
    },
    onmessage: null,
  },
  viewport: { center: { x: 0, y: 0 }, scrollAndZoomIntoView() {} },
  currentPage: { appendChild() {}, selection: [] },
  createFrame: () => new Frame(),
  createText: () => new Text(),
  createRectangle: () => {
    const n = new Node("RECTANGLE");
    n.fills = [];
    return n;
  },
  createComponentFromNode: (n) => {
    n.type = "COMPONENT";
    // A real instance is an independent subtree; deep-clone shape for the mock.
    n.createInstance = () => {
      // A real instance reproduces the main exactly, including every child's
      // resolved position. Cloning only the box sizes would leave children at
      // 0,0 and make the position check report huge phantom deltas.
      const clone = (src) => {
        const c = src.type === "TEXT" ? new Text() : new Frame();
        c.type = src.type === "COMPONENT" ? "INSTANCE" : src.type;
        c.name = src.name;
        c.width = src.width;
        c.height = src.height;
        for (const k of src.children || []) {
          const kc = clone(k);
          c.children.push(kc);
          kc.parent = c;
        }
        // Copy geometry after children are attached so no layout pass moves them.
        for (let i = 0; i < (src.children || []).length; i++) {
          c.children[i].x = src.children[i].x;
          c.children[i].y = src.children[i].y;
        }
        return c;
      };
      return clone(n);
    };
    return n;
  },
  createNodeFromSvg: (svg) => {
    if (typeof svg !== "string" || !svg.includes("<svg")) throw new Error("bad svg");
    const n = new Frame();
    n.type = "FRAME";
    return n;
  },
  createImage: (bytes) => {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error("bad image bytes");
    return { hash: `hash${bytes.length}` };
  },
  loadFontAsync: async (f) => {
    // Only Inter exists in this mock, matching a Figma install without Blender Pro.
    if (f.family !== "Inter") throw new Error("font not available");
  },
};

const ctx = vm.createContext({ figma, __html__: "", console, Uint8Array, Math, JSON });
vm.runInContext(readFileSync(resolve(root, "plugin/code.js"), "utf8"), ctx);

await figma.ui.onmessage({ type: "import", scene });

// ── verify built tree against the browser-measured spec ───────────────────
console.log("plugin log:");
for (const l of logs) console.log("  " + l);

let built = null;
const origAppend = figma.currentPage.appendChild;
// Rebuild capturing the root this time.
figma.currentPage.appendChild = (n) => {
  built = n;
};
logs.length = 0;
await figma.ui.onmessage({ type: "import", scene });
figma.currentPage.appendChild = origAppend;

let worst = 0;
let worstName = "";
let n = 0;
const compare = (spec, node, ox, oy) => {
  n++;
  const ax = ox + node.x;
  const ay = oy + node.y;
  const d = Math.max(Math.abs(ax - spec.x), Math.abs(ay - spec.y));
  if (d > worst) {
    worst = d;
    worstName = String(spec.name);
  }
  if (d > 1.5) {
    console.log(
      `  OFF ${String(spec.name).padEnd(16)} want ${spec.x.toFixed(1)},${spec.y.toFixed(1)}  got ${ax.toFixed(1)},${ay.toFixed(1)}  Δ${d.toFixed(1)}`,
    );
  }
  const kids = spec.children || [];
  const nodeKids = node.children || [];
  for (let i = 0; i < Math.min(kids.length, nodeKids.length); i++) {
    compare(kids[i], nodeKids[i], ax, ay);
  }
};

// The root is centred in the viewport; compare in frame-local space.
console.log("\nposition check (frame-local coords vs browser):");
compare(scene.frame, built, -built.x, -built.y);
console.log(`\n${n} nodes compared — worst delta ${worst.toFixed(2)}px (${worstName})`);
console.log(worst <= 1.5 ? "PASS ✓" : "FAIL ✗");
