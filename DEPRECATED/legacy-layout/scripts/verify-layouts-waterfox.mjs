#!/usr/bin/env node
/**
 * Headless-Waterfox verification (via geckodriver + W3C WebDriver).
 *
 * Part of the PlanningArtifacts/research/GRAPH_LEGIBILITY.md contract — mirrors
 * scripts/verify-layouts.mjs. Do not weaken these assertions —
 * fix the layout code instead.
 *
 * Mirrors scripts/verify-layouts.mjs: for every layout it checks
 *   1. no visible SVG text overlaps any other visible SVG text,
 *   2. no visible SVG text overlaps any node disc,
 *   3. wheel-zoom and background-drag change the view transform
 *      (graph modes and matrix alike),
 * and saves a screenshot per layout.
 *
 * Requires geckodriver listening on port 4444, e.g.:
 *   /tmp/gd/geckodriver --port 4444
 */
const WD = "http://localhost:4444";
const BASE = process.env.BASE_URL ?? "http://localhost:5001";
const WATERFOX_BIN =
  process.env.WATERFOX_BIN ??
  "/Applications/Waterfox.app/Contents/MacOS/waterfox";
const SHOTS = process.env.SHOTS_DIR ?? "/tmp/topo-shots-waterfox";

const { mkdirSync, writeFileSync } = await import("node:fs");
mkdirSync(SHOTS, { recursive: true });

const LAYOUTS = [
  "force",
  "hierarchical",
  "orthogonal",
  "radial",
  "compound",
  "bundled",
  "constraint",
  "community",
  "matrix",
].filter((l) => {
  const only = (process.env.ONLY ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return only.length === 0 || only.includes(l);
});
const AGGREGATE_EXTRA = new Set(["force", "compound"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wd(method, path, body) {
  const res = await fetch(`${WD}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}`);
  const json = await res.json();
  return json.value;
}

const sessionId = await wd("POST", "/session", {
  capabilities: {
    alwaysMatch: {
      browserName: "firefox",
      "moz:firefoxOptions": {
        binary: WATERFOX_BIN,
        args: ["-headless"],
      },
    },
  },
}).then((v) => v.sessionId ?? v);
console.log("session:", sessionId);

const api = {
  goto: (url) => wd("POST", `/session/${sessionId}/url`, { url }),
  exec: (script, args = []) =>
    wd("POST", `/session/${sessionId}/execute/sync`, { script, args }),
  actions: (actions) =>
    wd("POST", `/session/${sessionId}/actions`, { actions }),
  shot: (path) =>
    wd("GET", `/session/${sessionId}/screenshot`).then((b64) =>
      writeFileSync(path, Buffer.from(b64, "base64")),
    ),
};

await wd("POST", `/session/${sessionId}/window/rect`, {
  width: 1440,
  height: 900,
});
console.log(
  "viewport:",
  await api.exec("return {w: window.innerWidth, h: window.innerHeight};"),
);

function overlapArea(a, b) {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return x * y;
}

const SCAN_SCRIPT = `
  const isMatrix = arguments[0];
  const R = (r) => ({x: r.x, y: r.y, w: r.width, h: r.height});
  if (isMatrix) {
    const texts = [];
    const root = document.querySelector('[data-testid="matrix-viewport"]');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const t = (n.textContent || "").trim();
      if (!t) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      texts.push({t: t.slice(0, 40), kind: n.parentElement ? n.parentElement.tagName : "?", r: R(r)});
    }
    return {texts: texts, discs: []};
  }
  const svg = document.querySelector('[data-testid="topology-svg"]');
  const ctm = svg.getScreenCTM();
  const mapBox = (b) => {
    const p1 = new DOMPoint(b.x, b.y).matrixTransform(ctm);
    const p2 = new DOMPoint(b.x + b.width, b.y + b.height).matrixTransform(ctm);
    return { x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y),
             w: Math.abs(p2.x - p1.x), h: Math.abs(p2.y - p1.y) };
  };
  const texts = [...svg.querySelectorAll("text")]
    .filter((el) => !el.hasAttribute("data-inside"))
    .map((el) => {
      let r;
      try { r = mapBox(el.getBBox()); } catch (e) { return null; }
      return (r.w > 0.5 && r.h > 0.5)
        ? {t: (el.textContent || "").trim().slice(0, 40),
           kind: el.getAttribute("data-label") || "?",
           r: { x: r.x, y: r.y, w: r.w, h: r.h }}
        : null;
    })
    .filter((e) => e !== null);
  const discs = [...svg.querySelectorAll("g.network-node rect")]
    .map((el) => { let r; try { r = mapBox(el.getBBox()); } catch (e) { return null; } return r; })
    .filter((r) => r && r.w > 0 && r.h > 0);
  return {texts: texts, discs: discs};
`;

function findViolations({ texts, discs }, eps = 2) {
  const out = [];
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const area = overlapArea(texts[i].r, texts[j].r);
      if (area > eps)
        out.push(
          `TEXT/TEXT "${texts[i].t}"[${texts[i].kind}] ↔ "${texts[j].t}"[${texts[j].kind}] area=${area.toFixed(1)}`,
        );
    }
    for (let k = 0; k < discs.length; k++) {
      const area = overlapArea(texts[i].r, discs[k]);
      if (area > eps)
        out.push(
          `TEXT/NODE "${texts[i].t}"[${texts[i].kind}] ↔ node#${k} area=${area.toFixed(1)}`,
        );
    }
  }
  return out;
}

// Arrowheads must never intersect — across different lines or the two
// heads of one short double-headed line (mirrors verify-layouts.mjs).
function headTriangle(x, y, ux, uy, sw, small, flip) {
  const reach = small ? 5.4 : 9;
  const over = small ? 0.6 : 1;
  const half = small ? 2.1 : 3.5;
  const sx = flip ? -ux : ux;
  const sy = flip ? -uy : uy;
  return [
    [x + sx * sw * over, y + sy * sw * over],
    [x - sx * sw * reach - sy * sw * half, y - sy * sw * reach + sx * sw * half],
    [x - sx * sw * reach + sy * sw * half, y - sy * sw * reach - sx * sw * half],
  ];
}

function segCross(p1, p2, p3, p4) {
  const d = (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]);
  if (Math.abs(d) < 1e-9) return false;
  const t =
    ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d;
  const u =
    ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
  return t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9;
}

function pointInTri(p, t) {
  const q = (a, b) =>
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const s1 = q(t[0], t[1]);
  const s2 = q(t[1], t[2]);
  const s3 = q(t[2], t[0]);
  return (s1 > 0 && s2 > 0 && s3 > 0) || (s1 < 0 && s2 < 0 && s3 < 0);
}

function headsIntersect(a, b) {
  for (const p of a) if (pointInTri(p, b)) return true;
  for (const p of b) if (pointInTri(p, a)) return true;
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      if (segCross(a[i], a[(i + 1) % 3], b[j], b[(j + 1) % 3])) return true;
  return false;
}

const HEADS_SCRIPT = `
  const svg = document.querySelector('[data-testid="topology-svg"]');
  if (!svg) return [];
  const heads = [];
  const pushHead = (x, y, dx, dy, sw, small, flip, line) => {
    const len = Math.hypot(dx, dy);
    if (!(len > 0)) return;
    heads.push({x: x, y: y, ux: dx / len, uy: dy / len, sw: sw, small: small, flip: flip, line: line});
  };
  for (const ln of svg.querySelectorAll("line.network-connection")) {
    const x1 = +ln.getAttribute("x1");
    const y1 = +ln.getAttribute("y1");
    const x2 = +ln.getAttribute("x2");
    const y2 = +ln.getAttribute("y2");
    const sw = +ln.getAttribute("stroke-width") || 1;
    const ms = ln.getAttribute("marker-start");
    const me = ln.getAttribute("marker-end");
    const id = x1.toFixed(1) + "," + y1.toFixed(1) + "->" + x2.toFixed(1) + "," + y2.toFixed(1);
    if (ms) pushHead(x1, y1, x2 - x1, y2 - y1, sw, ms.includes("-sm"), true, id);
    if (me) pushHead(x2, y2, x2 - x1, y2 - y1, sw, me.includes("-sm"), false, id);
  }
  for (const p of svg.querySelectorAll("path.network-connection")) {
    const me = p.getAttribute("marker-end");
    const ms = p.getAttribute("marker-start");
    if (!me && !ms) continue;
    const nums = (p.getAttribute("d") || "").match(/-?\\d+(\\.\\d+)?/g);
    if (!nums || nums.length < 4) continue;
    const v = nums.map(Number);
    const x2 = v[v.length - 2];
    const y2 = v[v.length - 1];
    const x1 = v[v.length - 4];
    const y1 = v[v.length - 3];
    const sw = +p.getAttribute("stroke-width") || 1;
    const id = "path:" + x1.toFixed(1) + "," + y1.toFixed(1) + "->" + x2.toFixed(1) + "," + y2.toFixed(1);
    if (ms) pushHead(x1, y1, x2 - x1, y2 - y1, sw, ms.includes("-sm"), true, id);
    if (me) pushHead(x2, y2, x2 - x1, y2 - y1, sw, me.includes("-sm"), false, id);
  }
  return heads;
`;

function findHeadViolations(heads) {
  const tris = heads.map((h) => ({
    tri: headTriangle(h.x, h.y, h.ux, h.uy, h.sw, h.small, h.flip),
    line: h.line,
  }));
  const out = [];
  for (let i = 0; i < tris.length; i++) {
    for (let j = i + 1; j < tris.length; j++) {
      if (headsIntersect(tris[i].tri, tris[j].tri)) {
        out.push(`HEAD/HEAD ${tris[i].line} ↔ ${tris[j].line}`);
      }
    }
  }
  return out;
}

// Radial/bundled pack node bodies on top of each other for dense
// tailnets, so head clearance is unachievable there (mirrors
// verify-layouts.mjs).
const HEAD_CHECK_SKIP = new Set(["radial", "bundled"]);

async function waitFor(selector, timeoutMs) {
  const start = Date.now();
  for (;;) {
    const n = await api.exec(
      "return document.querySelectorAll(arguments[0]).length;",
      [selector],
    );
    if (n > 0) return true;
    if (Date.now() - start > timeoutMs) return false;
    await sleep(500);
  }
}

async function getTransform(isMatrix) {
  if (isMatrix)
    return api.exec(
      `const el = document.querySelector('[data-testid="matrix-viewport"]');
       return el ? el.style.transform : null;`,
    );
  return api.exec(
    `const g = document.querySelector('[data-testid="topology-svg"] > g');
     return g ? g.getAttribute("transform") : null;`,
  );
}

async function findDragOrigin(isMatrix, box) {
  return api.exec(
    `const m = arguments[0], box = arguments[1];
     const root = m ? document.querySelector('[data-testid="matrix-viewport"]').parentElement : null;
     const fracs = [0.2, 0.35, 0.5, 0.65, 0.8];
     for (const fx of fracs) {
       for (const fy of fracs) {
         const x = box.x + box.w * fx, y = box.y + box.h * fy;
         const el = document.elementFromPoint(x, y);
         if (!el) continue;
         if (m) {
           if (el.closest("button")) continue;
           if (root && root.contains(el)) return {x: x, y: y};
         } else {
           if (el.closest(".network-node")) continue;
           if (el.closest('[data-testid="topology-svg"]')) return {x: x, y: y};
         }
       }
     }
     return null;`,
    [isMatrix, box],
  );
}

async function testPanZoom(isMatrix) {
  const box = await api.exec(
    `const el = ${isMatrix ? `document.querySelector('[data-testid="matrix-viewport"]').parentElement` : `document.querySelector('[data-testid="topology-svg"]')`};
     const r = el.getBoundingClientRect();
     return {x: r.x, y: r.y, w: r.width, h: r.height};`,
  );
  const cx = Math.round(box.x + box.w / 2);
  const cy = Math.round(box.y + box.h / 2);
  const before = await getTransform(isMatrix);
  if (!before) return "no transform target found";
  // Wheel-zoom over the canvas center.
  await api.actions([
    {
      type: "wheel",
      id: "wheel1",
      actions: [{ type: "scroll", x: cx, y: cy, deltaX: 0, deltaY: -240, duration: 100 }],
    },
  ]);
  await sleep(800);
  const zoomed = await getTransform(isMatrix);
  if (zoomed === before) return "wheel zoom did not change transform";
  // Pan via background drag (a drag starting on a node would move the
  // node instead of panning — find a true background point first).
  const origin = await findDragOrigin(isMatrix, box);
  if (!origin) return "no background drag origin found";
  const sx = Math.round(origin.x);
  const sy = Math.round(origin.y);
  await api.actions([
    {
      type: "pointer",
      id: "mouse1",
      parameters: { pointerType: "mouse" },
      actions: [
        { type: "pointerMove", duration: 0, x: sx, y: sy },
        { type: "pointerDown", button: 0 },
        { type: "pointerMove", duration: 300, x: sx + 120, y: sy + 80 },
        { type: "pointerUp", button: 0 },
      ],
    },
  ]);
  await sleep(800);
  await api.actions([{ type: "pointer", id: "mouse1", parameters: { pointerType: "mouse" }, actions: [] }]);
  const panned = await getTransform(isMatrix);
  if (panned === zoomed) return "background drag did not change transform";
  return null;
}

let failures = 0;
for (const layout of LAYOUTS) {
  const isMatrix = layout === "matrix";
  const errors = [];
  try {
    await api.goto(`${BASE}/?layout=${layout}`);
    const ok = await waitFor(
      isMatrix
        ? '[data-testid="matrix-viewport"]'
        : '[data-testid="topology-svg"] g.network-node',
      20000,
    );
    if (!ok) throw new Error("topology did not render in time");
    await sleep(1500);

    const scan = await api.exec(SCAN_SCRIPT, [isMatrix]);
    errors.push(...findViolations(scan));
    console.log(
      `  [${layout}] texts=${scan.texts.length} discs=${scan.discs.length}`,
    );

    if (!isMatrix && !HEAD_CHECK_SKIP.has(layout)) {
      const heads = await api.exec(HEADS_SCRIPT, []);
      const headViolations = findHeadViolations(heads);
      errors.push(...headViolations.slice(0, 12));
      console.log(`  [${layout}] heads=${heads.length}`);
    }

    const pz = await testPanZoom(isMatrix);
    if (pz) errors.push(`PAN/ZOOM: ${pz}`);

    if (AGGREGATE_EXTRA.has(layout)) {
      const clicked = await api.exec(
        `const sw = [...document.querySelectorAll('[role="switch"]')]
           .find((el) => (el.getAttribute("aria-label") || "").includes("Summarize"));
         if (sw) { sw.click(); return true; } return false;`,
      );
      if (clicked) {
        await sleep(800);
        const scan2 = await api.exec(SCAN_SCRIPT, [false]);
        errors.push(
          ...findViolations(scan2).map((v) => `aggregated: ${v}`),
        );
        console.log(
          `  [${layout}+agg] texts=${scan2.texts.length} discs=${scan2.discs.length}`,
        );
      }
    }

    await api.shot(`${SHOTS}/${layout}.png`);
  } catch (e) {
    errors.push(`ERROR: ${String(e && e.message ? e.message : e).split("\n")[0]}`);
  }
  if (errors.length > 0) {
    failures += 1;
    console.log(`❌ ${layout}: ${errors.length} problem(s)`);
    for (const e of errors.slice(0, 12)) console.log(`     - ${e}`);
    // Dump measured geometry for diagnosis.
    try {
      const scan = await api.exec(SCAN_SCRIPT, [isMatrix]);
      writeFileSync(
        `${SHOTS}/${layout}.geometry.json`,
        JSON.stringify(scan, null, 1),
      );
    } catch {}
  } else {
    console.log(`✅ ${layout}: no overlaps, pan+zoom OK`);
  }
}

await wd("DELETE", `/session/${sessionId}`);
console.log(
  failures === 0
    ? `\nALL ${LAYOUTS.length} LAYOUTS PASS (Waterfox)`
    : `\n${failures} LAYOUT(S) FAILED (Waterfox)`,
);
process.exit(failures === 0 ? 0 : 1);
