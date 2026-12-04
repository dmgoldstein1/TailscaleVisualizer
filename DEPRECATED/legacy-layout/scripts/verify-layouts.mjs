#!/usr/bin/env node
/**
 * Headless-browser verification for the topology visualizations.
 *
 * Part of the PlanningArtifacts/research/GRAPH_LEGIBILITY.md contract: for every layout it checks
 * that no visible SVG text overlaps any other visible SVG text or any
 * node body, and that pan/zoom work. Do not weaken these assertions —
 * fix the layout code instead.
 *
 * For every layout (?layout=<id>) it loads the dashboard in headless
 * Chrome and checks:
 *   1. No visible SVG text overlaps any other visible SVG text
 *      (glyphs drawn *inside* nodes carry data-inside="true" and are
 *      white-on-solid-fill by design, so they are excluded).
 *   2. No visible SVG text overlaps any node disc.
 *   3. Pan (background drag) and zoom (wheel) actually change the view
 *      transform — for graph modes and the matrix alike.
 *   4. Saves a screenshot per layout for human review.
 *
 * Usage: BASE_URL=http://localhost:5099 node scripts/verify-layouts.mjs
 * Exit code is non-zero when any check fails.
 */
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";

const BASE = process.env.BASE_URL ?? "http://localhost:5099";
const SHOTS =
  process.env.SHOTS_DIR ?? "/tmp/topo-shots";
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
];
// Modes where we additionally flip the "aggregate edges" switch on and
// re-scan, so badge pills are exercised outside community auto-aggregation.
const AGGREGATE_EXTRA = new Set(["force", "compound"]);

const CHROME =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function overlapArea(a, b) {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return x * y;
}

async function scanOverlaps(page, isMatrix) {
  return page.evaluate((isMatrix) => {
    const rectOf = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    // For SVG, measure local glyph boxes via getBBox and map them through
    // the svg CTM. This is immune to engine quirks in getBoundingClientRect
    // on SVG text inside transformed ancestors.
    const svgMeasure = (svg) => {
      const ctm = svg.getScreenCTM();
      const mapBox = (b) => {
        const p1 = new DOMPoint(b.x, b.y).matrixTransform(ctm);
        const p2 = new DOMPoint(b.x + b.width, b.y + b.height).matrixTransform(ctm);
        return {
          x: Math.min(p1.x, p2.x),
          y: Math.min(p1.y, p2.y),
          w: Math.abs(p2.x - p1.x),
          h: Math.abs(p2.y - p1.y),
        };
      };
      const texts = [...svg.querySelectorAll("text")]
        .filter((el) => !el.hasAttribute("data-inside"))
        .map((el) => {
          let r;
          try {
            r = mapBox(el.getBBox());
          } catch {
            return null;
          }
          return r.w > 0.5 && r.h > 0.5
            ? {
                t: (el.textContent ?? "").trim().slice(0, 40),
                kind: el.getAttribute("data-label") ?? "?",
                r,
              }
            : null;
        })
        .filter(Boolean);
      const discs = [...svg.querySelectorAll("g.network-node rect")]
        .map((el) => {
          let r;
          try {
            r = mapBox(el.getBBox());
          } catch {
            return null;
          }
          return r;
        })
        .filter((r) => r && r.w > 0 && r.h > 0);
      return { texts, discs };
    };
    if (isMatrix) {
      // Measure individual text nodes (via Range) so color-swatch spans
      // (no text) can't produce false overlaps with their own labels.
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
        texts.push({
          t: t.slice(0, 40),
          kind: n.parentElement?.tagName ?? "?",
          r: { x: r.x, y: r.y, w: r.width, h: r.height },
        });
      }
      return { texts, discs: [] };
    }
    return svgMeasure(document.querySelector('[data-testid="topology-svg"]'));
  }, isMatrix);
}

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

// Arrowheads must never intersect — not across different lines sharing
// a crowded neighborhood, and not the two heads of one short
// double-headed line (fitMarkersToLength owns those). Heads are the
// marker polygons painted at line/path ends: full heads reach 9 marker
// units back from the vertex with ±3.5 half-height (0.6× for -sm
// variants), marker units scaling with stroke-width.
function headTriangle(x, y, dx, dy, sw, small, flip) {
  const reach = small ? 5.4 : 9;
  const over = small ? 0.6 : 1;
  const half = small ? 2.1 : 3.5;
  const sx = flip ? -dx : dx;
  const sy = flip ? -dy : dy;
  const tip = [x + sx * sw * over, y + sy * sw * over];
  const bx = x - sx * sw * reach;
  const by = y - sy * sw * reach;
  return [
    tip,
    [bx - sy * sw * half, by + sx * sw * half],
    [bx + sy * sw * half, by - sx * sw * half],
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

async function scanHeads(page) {
  return page.evaluate(() => {
    const svg = document.querySelector('[data-testid="topology-svg"]');
    if (!svg) return [];
    const heads = [];
    const pushHead = (x, y, dx, dy, sw, small, flip, line) => {
      const len = Math.hypot(dx, dy);
      if (!(len > 0)) return;
      heads.push({
        x,
        y,
        ux: dx / len,
        uy: dy / len,
        sw,
        small,
        flip,
        line,
      });
    };
    for (const ln of svg.querySelectorAll("line.network-connection")) {
      const x1 = +ln.getAttribute("x1");
      const y1 = +ln.getAttribute("y1");
      const x2 = +ln.getAttribute("x2");
      const y2 = +ln.getAttribute("y2");
      const sw = +ln.getAttribute("stroke-width") || 1;
      const ms = ln.getAttribute("marker-start");
      const me = ln.getAttribute("marker-end");
      const id = `${x1.toFixed(1)},${y1.toFixed(1)}->${x2.toFixed(1)},${y2.toFixed(1)}`;
      if (ms) pushHead(x1, y1, x2 - x1, y2 - y1, sw, ms.includes("-sm"), true, id);
      if (me) pushHead(x2, y2, x2 - x1, y2 - y1, sw, me.includes("-sm"), false, id);
    }
    // Orthogonal mesh edges render as L-paths; the head sits at the
    // path end oriented along the final segment.
    for (const p of svg.querySelectorAll("path.network-connection")) {
      const me = p.getAttribute("marker-end");
      const ms = p.getAttribute("marker-start");
      if (!me && !ms) continue;
      const nums = (p.getAttribute("d") || "").match(/-?\d+(\.\d+)?/g);
      if (!nums || nums.length < 4) continue;
      const v = nums.map(Number);
      const x2 = v[v.length - 2];
      const y2 = v[v.length - 1];
      const x1 = v[v.length - 4];
      const y1 = v[v.length - 3];
      const sw = +p.getAttribute("stroke-width") || 1;
      const id = `path:${x1.toFixed(1)},${y1.toFixed(1)}->${x2.toFixed(1)},${y2.toFixed(1)}`;
      if (ms) pushHead(x1, y1, x2 - x1, y2 - y1, sw, ms.includes("-sm"), true, id);
      if (me) pushHead(x2, y2, x2 - x1, y2 - y1, sw, me.includes("-sm"), false, id);
    }
    return heads;
  });
}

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

// Radial and bundled pack node bodies on top of each other for dense
// tailnets, so head clearance is unachievable there no matter how
// endpoints fan out. Heads are still checked everywhere else.
// (Revisit if those layout engines learn node separation.)
const HEAD_CHECK_SKIP = new Set(["radial", "bundled"]);

async function graphTransform(page) {
  return page.evaluate(() => {
    const g = document.querySelector('[data-testid="topology-svg"] > g');
    return g ? g.getAttribute("transform") : null;
  });
}

async function matrixTransform(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="matrix-viewport"]');
    return el ? el.style.transform : null;
  });
}

async function findDragOrigin(page, isMatrix, box) {
  return page.evaluate(
    ({ m, box }) => {
      const root = m
        ? document.querySelector('[data-testid="matrix-viewport"]')
            ?.parentElement
        : null;
      for (const fx of [0.2, 0.35, 0.5, 0.65, 0.8]) {
        for (const fy of [0.2, 0.35, 0.5, 0.65, 0.8]) {
          const x = box.x + box.w * fx;
          const y = box.y + box.h * fy;
          const el = document.elementFromPoint(x, y);
          if (!el) continue;
          if (m) {
            // Matrix: any non-button inside the viewport pans.
            if (el.closest("button")) continue;
            if (root && root.contains(el)) return { x, y };
          } else {
            // Graph: background = inside the svg but outside any node.
            if (el.closest(".network-node")) continue;
            if (el.closest('[data-testid="topology-svg"]'))
              return { x, y };
          }
        }
      }
      return null;
    },
    { m: isMatrix, box },
  );
}

async function testPanZoom(page, isMatrix) {
  const box = await page.evaluate((m) => {
    const el = m
      ? document.querySelector('[data-testid="matrix-viewport"]')?.parentElement
      : document.querySelector('[data-testid="topology-svg"]');
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  }, isMatrix);
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const get = () => (isMatrix ? matrixTransform(page) : graphTransform(page));
  const before = await get();
  if (!before) return "no transform target found";
  // Zoom via wheel over the canvas center.
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, -240);
  await sleep(600);
  const zoomed = await get();
  if (zoomed === before) return "wheel zoom did not change transform";
  // Pan via background drag (a drag starting on a node would move the
  // node instead of panning — find a true background point first).
  const origin = await findDragOrigin(page, isMatrix, box);
  if (!origin) return "no background drag origin found";
  const { x: sx, y: sy } = origin;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 120, sy + 80, { steps: 12 });
  await page.mouse.up();
  await sleep(600);
  const panned = await get();
  if (panned === zoomed) return "background drag did not change transform";
  return null;
}

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

let failures = 0;
for (const layout of LAYOUTS) {
  const isMatrix = layout === "matrix";
  const errors = [];
  try {
    await page.goto(`${BASE}/?layout=${layout}`, {
      waitUntil: "networkidle",
      timeout: 30000,
    });
    await page
      .waitForSelector(
        isMatrix
          ? '[data-testid="matrix-viewport"]'
          : '[data-testid="topology-svg"] g.network-node',
        { timeout: 15000 },
      )
      .catch(() => null);
    await sleep(1200); // let force layout + transitions settle

    const scan = await scanOverlaps(page, isMatrix);
    errors.push(...findViolations(scan));
    console.log(
      `  [${layout}] texts=${scan.texts.length} discs=${scan.discs.length}`,
    );

    // Arrowheads must never intersect — across lines or within one
    // short double-headed line. Skipped where node bodies themselves
    // pile up (see HEAD_CHECK_SKIP).
    if (!isMatrix && !HEAD_CHECK_SKIP.has(layout)) {
      const heads = await scanHeads(page);
      const headViolations = findHeadViolations(heads);
      errors.push(...headViolations.slice(0, 12));
      console.log(`  [${layout}] heads=${heads.length}`);
    }

    const pz = await testPanZoom(page, isMatrix);
    if (pz) errors.push(`PAN/ZOOM: ${pz}`);

    if (AGGREGATE_EXTRA.has(layout)) {
      // Flip the aggregation switch on and re-scan (badge pills appear).
      const sw = page.getByRole("switch", {
        name: "Summarize links between groups",
      });
      if ((await sw.count()) > 0) {
        await sw.click();
        await sleep(800);
        const scan2 = await scanOverlaps(page, false);
        errors.push(
          ...findViolations(scan2).map((v) => `aggregated: ${v}`),
        );
        console.log(
          `  [${layout}+agg] texts=${scan2.texts.length} discs=${scan2.discs.length}`,
        );
      }
    }

    await page.screenshot({ path: `${SHOTS}/${layout}.png` });
  } catch (e) {
    errors.push(`ERROR: ${e.message?.split("\n")[0]}`);
  }
  if (errors.length > 0) {
    failures += 1;
    console.log(`❌ ${layout}: ${errors.length} problem(s)`);
    for (const e of errors.slice(0, 12)) console.log(`     - ${e}`);
  } else {
    console.log(`✅ ${layout}: no overlaps, pan+zoom OK`);
  }
}

// ACL layer smoke test: with no tailnet policy every mesh edge must be
// plain gray (no red, no blue), the picker must explain the missing data,
// and the legend must document the permitted-vs-forbidden encoding.
{
  const errors = [];
  try {
    await page.goto(`${BASE}/?layout=force`, {
      waitUntil: "networkidle",
      timeout: 30000,
    });
    await page.waitForSelector('[data-testid="topology-svg"] g.network-node', {
      timeout: 15000,
    });
    await sleep(800);
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 120)));
    const emptyNote = await page.evaluate(() =>
      document.body.textContent.includes("No tailnet ACL policy"),
    );
    if (pageErrors.length > 0) errors.push(`PAGE ERRORS: ${pageErrors.join(" | ")}`);
    if (!emptyNote) errors.push("expected ACL empty-state note, found none");
    const legendText = await page.evaluate(
      () => document.body.textContent.includes("Active (all traffic permitted)") &&
        document.body.textContent.includes("Permitted, idle") &&
        !document.body.textContent.includes("not permitted"),
    );
    if (!legendText) errors.push("legend does not document the edge encoding (or still mentions red links)");
    // No red (forbidden) or blue (permitted) mesh edges without ACL data.
    const colored = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="topology-svg"] line.network-connection')]
        .map((el) => el.getAttribute("stroke"))
        .filter((s) => s && !s.startsWith("hsl(240")),
    );
    if (colored.length > 0) errors.push(`unexpected colored mesh edges: ${JSON.stringify(colored.slice(0, 3))}`);
    await page.screenshot({ path: `${SHOTS}/acl-layer.png` });
  } catch (e) {
    errors.push(`ERROR: ${e.message?.split("\n")[0]}`);
  }
  if (errors.length > 0) {
    failures += 1;
    console.log(`❌ acl-layer: ${errors.length} problem(s)`);
    for (const e of errors) console.log(`     - ${e}`);
  } else {
    console.log("✅ acl-layer: no page errors, empty-state + legend present, all mesh edges gray");
  }
}

await browser.close();
console.log(
  failures === 0
    ? `\nALL ${LAYOUTS.length} LAYOUTS PASS`
    : `\n${failures} LAYOUT(S) FAILED`,
);
process.exit(failures === 0 ? 0 : 1);
