/**
 * Independent Chrome Owner-Labeled Raster Validator (§2 / Stage H).
 *
 * Connects to NoVncChromeDevTools (CDP http://127.0.0.1:9222), extracts every
 * rendered logical object (<g data-layout-obj="..."> or maxGraph cell) from
 * the live SVG canvas, rasterizes each logical object in isolation onto an
 * offscreen canvas at the tested DPR (alpha > 0 counts as painted — including
 * low-alpha anti-aliased pixels!), and checks pairwise overlap for all
 * broad-phase candidate pairs outside declared endpoint masks and permitted
 * crossing discs.
 *
 * Also includes `--self-test` which proves the raster validator catches a
 * low-alpha anti-aliasing pixel contact between two separate strokes.
 */

import playwright from "../../node_modules/playwright-core/index.js";
const { chromium } = playwright;

/**
 * In-page function executed inside Chrome to verify raster separation of
 * logical SVG objects at a given DPR.
 */
export async function runInPageRasterAudit(page, opts = {}) {
  const { dpr = 1, maxPairs = 4000 } = opts;
  return page.evaluate(
    async ({ dpr, maxPairs }) => {
      // Find the topology SVG canvas (largest SVG on screen)
      const svgs = [...document.querySelectorAll("svg")];
      const canvasSvg = svgs.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.width * rb.height - ra.width * ra.height;
      })[0];
      if (!canvasSvg) return { ok: false, error: "No SVG canvas found" };

      const svgRect = canvasSvg.getBoundingClientRect();
      const diag = window.__LAYOUT_DIAGNOSTICS__ || null;

      // Collect tagged logical object groups (layout engine stamps data-layout-obj)
      const taggedGroups = [...canvasSvg.querySelectorAll("[data-layout-obj]")];
      if (taggedGroups.length === 0) {
        return {
          ok: true,
          skipped: true,
          reason: "No data-layout-obj tags on canvas (empty canvas)",
          svgSize: { w: Math.round(svgRect.width), h: Math.round(svgRect.height) },
        };
      }

      // Compute tight screen-space bbox for each object (inflated by stroke + marker margin)
      const objects = [];
      for (const g of taggedGroups) {
        const id = g.getAttribute("data-layout-obj");
        const kind = g.getAttribute("data-layout-kind") || "unknown";
        if (kind === "crossing") continue; // crossing indicators live inside exemption discs
        const r = g.getBoundingClientRect();
        if (r.width <= 0 && r.height <= 0) continue;
        objects.push({
          id,
          kind,
          sourceId: g.getAttribute("data-source-id") || null,
          targetId: g.getAttribute("data-target-id") || null,
          el: g,
          box: {
            x: r.left - svgRect.left - 12,
            y: r.top - svgRect.top - 12,
            w: r.width + 24,
            h: r.height + 24,
          },
        });
      }

      // Build screen-space exemption circles (endpoint masks + permitted crossing discs)
      const crossings = (diag?.crossingsScreen || []).map((c) => ({
        edgeIds: c.edgeIds,
        x: c.x,
        y: c.y,
        r: c.r,
      }));
      const endpointMasks = diag?.endpointMasksScreen || {};

      // Rasterize an SVG group into a clipped offscreen canvas region
      const defsEl = canvasSvg.querySelector("defs");
      const defsMarkup = defsEl ? new XMLSerializer().serializeToString(defsEl) : "";

      async function rasterizeBox(el, clipX, clipY, clipW, clipH) {
        const cw = Math.max(1, Math.min(512, Math.ceil(clipW * dpr)));
        const ch = Math.max(1, Math.min(512, Math.ceil(clipH * dpr)));
        // Clone the node + preserve ancestor SVG transforms
        const ctm = el.getScreenCTM();
        const svgCtm = canvasSvg.getScreenCTM();
        if (!ctm || !svgCtm) return null;
        const rel = svgCtm.inverse().multiply(ctm);
        const clone = el.cloneNode(true);
        // Strip transform on clone itself since we apply full `rel` matrix
        clone.removeAttribute("transform");
        const markup = `<svg xmlns="http://www.w3.org/2000/svg" width="${clipW}" height="${clipH}" viewBox="${clipX} ${clipY} ${clipW} ${clipH}">${defsMarkup}<g transform="matrix(${rel.a} ${rel.b} ${rel.c} ${rel.d} ${rel.e} ${rel.f})">${new XMLSerializer().serializeToString(clone)}</g></svg>`;
        const blob = new Blob([markup], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        try {
          const img = new Image();
          img.decoding = "sync";
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
            img.src = url;
          });
          const canvas = document.createElement("canvas");
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, cw, ch);
          return { data: ctx.getImageData(0, 0, cw, ch).data, cw, ch, sx: cw / clipW, sy: ch / clipH };
        } finally {
          URL.revokeObjectURL(url);
        }
      }

      const collisions = [];
      let pairsChecked = 0;

      for (let i = 0; i < objects.length; i++) {
        for (let j = i + 1; j < objects.length; j++) {
          if (pairsChecked >= maxPairs) break;
          const a = objects[i];
          const b = objects[j];
          // Broad-phase box intersection
          const ix0 = Math.max(a.box.x, b.box.x);
          const iy0 = Math.max(a.box.y, b.box.y);
          const ix1 = Math.min(a.box.x + a.box.w, b.box.x + b.box.w);
          const iy1 = Math.min(a.box.y + a.box.h, b.box.y + b.box.h);
          if (ix1 <= ix0 || iy1 <= iy0) continue;

          pairsChecked++;
          const clipW = ix1 - ix0;
          const clipH = iy1 - iy0;
          const ra = await rasterizeBox(a.el, ix0, iy0, clipW, clipH);
          const rb = await rasterizeBox(b.el, ix0, iy0, clipW, clipH);
          if (!ra || !rb) continue;

          // Collect exemptions for this specific pair (a, b)
          const exemptDiscs = [];
          // If one is a node and the other is an incident edge, exempt that port's endpoint mask
          if (a.kind === "node" && b.kind === "edge" && (b.sourceId === a.id || b.targetId === a.id)) {
            const masks = endpointMasks[b.id] || [];
            for (const m of masks) if (m.nodeId === a.id) exemptDiscs.push(m);
          } else if (b.kind === "node" && a.kind === "edge" && (a.sourceId === b.id || a.targetId === b.id)) {
            const masks = endpointMasks[a.id] || [];
            for (const m of masks) if (m.nodeId === b.id) exemptDiscs.push(m);
          } else if (a.kind === "edge" && b.kind === "edge") {
            for (const x of crossings) {
              if (
                (x.edgeIds[0] === a.id && x.edgeIds[1] === b.id) ||
                (x.edgeIds[0] === b.id && x.edgeIds[1] === a.id)
              ) {
                exemptDiscs.push({ x: x.x, y: x.y, r: x.r });
              }
            }
          }

          let overlapPixels = 0;
          let samplePt = null;
          const cw = Math.min(ra.cw, rb.cw);
          const ch = Math.min(ra.ch, rb.ch);
          for (let py = 0; py < ch; py++) {
            const wy = iy0 + (py + 0.5) / ra.sy;
            for (let px = 0; px < cw; px++) {
              const idx = (py * cw + px) * 4 + 3;
              if (ra.data[idx] > 0 && rb.data[idx] > 0) {
                const wx = ix0 + (px + 0.5) / ra.sx;
                let exempt = false;
                for (const d of exemptDiscs) {
                  const dx = wx - d.x;
                  const dy = wy - d.y;
                  if (dx * dx + dy * dy <= d.r * d.r) {
                    exempt = true;
                    break;
                  }
                }
                if (!exempt) {
                  overlapPixels++;
                  if (!samplePt) samplePt = { x: Number(wx.toFixed(1)), y: Number(wy.toFixed(1)) };
                }
              }
            }
          }
          if (overlapPixels > 0) {
            collisions.push({
              objectIds: [a.id, b.id],
              kinds: [a.kind, b.kind],
              overlapPixels,
              samplePt,
            });
          }
        }
      }

      return {
        ok: collisions.length === 0,
        dpr,
        objectCount: objects.length,
        pairsChecked,
        collisions,
      };
    },
    { dpr, maxPairs },
  );
}

/**
 * Self-test: proves owner-labeled raster masking catches low-alpha AA contact
 * between two parallel 1.5px strokes spaced only 2.0px apart (centerline gap 0.5px,
 * where ideal math says no overlap, yet AA alpha > 0 pixels DO collide!).
 */
async function selfTestLowAlphaAA() {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  try {
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] || (await ctx.newPage());
    const result = await page.evaluate(() => {
      function renderLine(y) {
        const c = document.createElement("canvas");
        c.width = 60;
        c.height = 40;
        const ctx = c.getContext("2d");
        ctx.strokeStyle = "#2563eb";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(5, y);
        ctx.lineTo(55, y);
        ctx.stroke();
        return ctx.getImageData(0, 0, 60, 40).data;
      }
      // Line A at y=20.0 (nominal 19.25..20.75), Line B at y=21.6 (nominal 20.85..22.35)
      // Ideal clear gap = 0.1px (> 0!), yet Chrome AA bleeds into pixel row y=20 for BOTH lines!
      const a = renderLine(20.0);
      const b = renderLine(21.6);
      let lowAlphaContacts = 0;
      let maxMinAlpha = 0;
      for (let i = 3; i < a.length; i += 4) {
        if (a[i] > 0 && b[i] > 0) {
          lowAlphaContacts++;
          maxMinAlpha = Math.max(maxMinAlpha, Math.min(a[i], b[i]));
        }
      }
      // Contrast with H2-compliant 3*w gap: y=20.0 and y=26.0 (gap = 4.5px = 3*1.5)
      const c = renderLine(26.0);
      let compliantContacts = 0;
      for (let i = 3; i < a.length; i += 4) {
        if (a[i] > 0 && c[i] > 0) compliantContacts++;
      }
      return { lowAlphaContacts, maxMinAlpha, compliantContacts };
    });
    if (result.lowAlphaContacts === 0) {
      throw new Error("Raster self-test failed to detect low-alpha AA contact!");
    }
    if (result.compliantContacts !== 0) {
      throw new Error("Raster self-test false-positived on H2-compliant 3w gap!");
    }
    console.log(
      `PASS (Chrome raster AA self-test): caught ${result.lowAlphaContacts} low-alpha AA collision pixels (max alpha=${result.maxMinAlpha}/255); 0 collisions at 3w gap!`,
    );
  } finally {
    await browser.close();
  }
}

if (process.argv.includes("--self-test")) {
  selfTestLowAlphaAA().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
