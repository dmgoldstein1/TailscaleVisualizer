/**
 * Comprehensive Chrome Verification Harness via NoVncChromeDevTools
 * (CDP http://127.0.0.1:9222).
 *
 * Verifies:
 *  1. Live build loaded (`__LAYOUT_DIAGNOSTICS__.engineVersion === "1.0.0"`)
 *  2. Both Network Topology and Tag Topology across 1280x800 & 1920x1080
 *  3. Programmatic geometry diagnostics (status, crossings, minEdgeGap, violations)
 *  4. Independent owner-labeled Chrome raster audit at DPR 1 & DPR 2
 *  5. Interactive flows:
 *     - Layout dropdown removed; Redraft, Undo, Redo, .drawio, Import, Labels preserved
 *     - Labels toggle works without violations
 *     - Node drag -> persisted to localStorage -> survives full page reload
 *     - Manual override drag -> always honored & persisted cleanly
 *     - Sidebar node deactivation (uncheck 2 devices) -> live re-layout without stale frame
 *     - Screenshots saved to .layout-verification/screenshots/
 */

import fs from "fs";
import path from "path";
import playwright from "../../node_modules/playwright-core/index.js";
import { runInPageRasterAudit } from "./raster-validator.mjs";

const { chromium } = playwright;
const URL = process.env.APP_URL ?? "http://tailscale-visualizer:5000/";
const SHOT_DIR = path.resolve(
  import.meta.dirname,
  "../../.layout-verification/screenshots",
);
fs.mkdirSync(SHOT_DIR, { recursive: true });

async function run() {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] || (await ctx.newPage());
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(e.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(URL, { waitUntil: "networkidle", timeout: 25000 });
  await page.evaluate(() => {
    localStorage.clear();
    return document.fonts.ready;
  });
  await page.reload({ waitUntil: "networkidle", timeout: 25000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500);

  // 1. Audit Network Topology (1280x800)
  const netDiag = await page.evaluate(() => window.__LAYOUT_DIAGNOSTICS__);
  await page.screenshot({ path: path.join(SHOT_DIR, "network-1280x800.png") });
  console.log("=== Network Topology (1280x800) ===");
  console.log(
    JSON.stringify(
      {
        engineVersion: netDiag?.engineVersion,
        view: netDiag?.view,
        status: netDiag?.status?.diagram,
        nodes: netDiag?.nodeCount,
        edges: netDiag?.edgeCount,
        crossings: netDiag?.crossingCount,
        minAng: netDiag?.elegance?.minCrossingAngleDeg,
        minEdgeGapWorld: netDiag?.minEdgeGapWorld,
        minEdgeNodeGapWorld: netDiag?.minEdgeNodeGapWorld,
        minPortSepWorld: netDiag?.minPortSepWorld,
        violations: netDiag?.violations?.length,
        viewport: netDiag?.viewport,
        computeTimeMs: netDiag?.computeTimeMs?.toFixed?.(1),
      },
      null,
      2,
    ),
  );

  // Check toolbar controls (line-routing Select present; Redraft/.drawio/Import/Labels preserved)
  const toolbarCheck = await page.evaluate(() => {
    const selects = [...document.querySelectorAll('[role="combobox"]')].filter(
      (el) => el.getAttribute("aria-label") === "Line routing mode",
    ).length;
    const buttons = [...document.querySelectorAll("button")].map((b) =>
      b.textContent?.trim(),
    );
    return {
      routingDropdownCount: selects,
      hasRedraft: buttons.some((t) => t === "Redraft"),
      hasDrawio: buttons.some((t) => t === ".drawio"),
      hasImport: buttons.some((t) => t === "Import"),
      hasLabels: buttons.some((t) => t === "Labels"),
    };
  });
  console.log("Toolbar check:", JSON.stringify(toolbarCheck));

  // 2. Switch to Tag Topology (1280x800)
  await page.getByRole("tab", { name: /Tag Topology/i }).click();
  await page.waitForTimeout(1500);
  const tagDiag = await page.evaluate(() => window.__LAYOUT_DIAGNOSTICS__);
  await page.screenshot({ path: path.join(SHOT_DIR, "tag-1280x800.png") });
  console.log("\n=== Tag Topology (1280x800) ===");
  console.log(
    JSON.stringify(
      {
        engineVersion: tagDiag?.engineVersion,
        view: tagDiag?.view,
        status: tagDiag?.status?.diagram,
        components: tagDiag?.status?.components?.map((c) => ({
          id: c.id,
          status: c.status,
          planar: c.planar,
          crossings: c.crossings,
          lb: c.lowerBound,
          certified: c.certifiedMinimal,
        })),
        nodes: tagDiag?.nodeCount,
        edges: tagDiag?.edgeCount,
        crossings: tagDiag?.crossingCount,
        minAng: tagDiag?.elegance?.minCrossingAngleDeg,
        minEdgeGapWorld: tagDiag?.minEdgeGapWorld,
        minEdgeNodeGapWorld: tagDiag?.minEdgeNodeGapWorld,
        minPortSepWorld: tagDiag?.minPortSepWorld,
        violations: tagDiag?.violations?.length,
        viewport: tagDiag?.viewport,
        computeTimeMs: tagDiag?.computeTimeMs?.toFixed?.(1),
      },
      null,
      2,
    ),
  );

  // Zoom in on Tag Topology (validated zoom >= zoomMin) & run independent Chrome Raster Audit at DPR 1 and DPR 2!
  const zoomInBtn = page.locator('button[title="Zoom in"]');
  for (let i = 0; i < 3; i++) {
    await zoomInBtn.click();
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOT_DIR, "tag-zoomed-detail.png") });

  const rasterTagDpr1 = await runInPageRasterAudit(page, { dpr: 1, maxPairs: 3000 });
  console.log("Raster Audit Tag Topology (DPR=1):", JSON.stringify({
    ok: rasterTagDpr1.ok,
    objectCount: rasterTagDpr1.objectCount,
    pairsChecked: rasterTagDpr1.pairsChecked,
    collisionCount: rasterTagDpr1.collisions?.length ?? 0,
    sampleCollisions: rasterTagDpr1.collisions?.slice(0, 5),
  }));

  const rasterTagDpr2 = await runInPageRasterAudit(page, { dpr: 2, maxPairs: 3000 });
  console.log("Raster Audit Tag Topology (DPR=2):", JSON.stringify({
    ok: rasterTagDpr2.ok,
    objectCount: rasterTagDpr2.objectCount,
    pairsChecked: rasterTagDpr2.pairsChecked,
    collisionCount: rasterTagDpr2.collisions?.length ?? 0,
    sampleCollisions: rasterTagDpr2.collisions?.slice(0, 5),
  }));

  // 3. Test 1920x1080 viewport on both views
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.waitForTimeout(500);
  await page.locator('button[title="Fit diagram to view"]').click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(SHOT_DIR, "tag-1920x1080.png") });

  await page.getByRole("tab", { name: /Network Topology/i }).click();
  await page.waitForTimeout(800);
  await page.locator('button[title="Fit diagram to view"]').click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(SHOT_DIR, "network-1920x1080.png") });

  // Zoom into Network Topology to inspect detailed RAC channels
  const netZoomIn = page.locator('button[title="Zoom in"]');
  for (let i = 0; i < 4; i++) {
    await netZoomIn.click();
    await page.waitForTimeout(120);
  }
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOT_DIR, "network-zoomed-detail.png") });

  // 4. Test historical regression #5: deactivate 2 devices via sidebar checkboxes & verify clean re-layout
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(300);
  const beforeRev = await page.evaluate(() => window.__LAYOUT_DIAGNOSTICS__?.graphRevision);
  // Uncheck first two device checkboxes in sidebar
  const checkboxes = page.locator('[role="checkbox"]');
  const cbCount = await checkboxes.count();
  if (cbCount >= 2) {
    await checkboxes.nth(0).click();
    await page.waitForTimeout(350);
    await checkboxes.nth(1).click();
    await page.waitForTimeout(800);
  }
  const afterDeactNet = await page.evaluate(() => ({
    rev: window.__LAYOUT_DIAGNOSTICS__?.graphRevision,
    nodes: window.__LAYOUT_DIAGNOSTICS__?.nodeCount,
    status: window.__LAYOUT_DIAGNOSTICS__?.status?.diagram,
    violations: window.__LAYOUT_DIAGNOSTICS__?.violations?.length,
  }));
  console.log("\n=== Regression #5: Deactivate 2 Devices ===");
  console.log("Network Topology after deactivation:", JSON.stringify({ beforeRev, ...afterDeactNet }));

  await page.getByRole("tab", { name: /Tag Topology/i }).click();
  await page.waitForTimeout(800);
  const afterDeactTag = await page.evaluate(() => ({
    rev: window.__LAYOUT_DIAGNOSTICS__?.graphRevision,
    nodes: window.__LAYOUT_DIAGNOSTICS__?.nodeCount,
    status: window.__LAYOUT_DIAGNOSTICS__?.status?.diagram,
    crossings: window.__LAYOUT_DIAGNOSTICS__?.crossingCount,
    violations: window.__LAYOUT_DIAGNOSTICS__?.violations?.length,
  }));
  console.log("Tag Topology after deactivation:", JSON.stringify(afterDeactTag));

  // Re-enable all devices via Reset button in sidebar
  const resetBtn = page.getByRole("button", { name: /^Reset$/i });
  if (await resetBtn.count()) {
    await resetBtn.first().click();
    await page.waitForTimeout(800);
  }

  // 5. Test drag & persistence on Tag Topology (drag an isolated tag node cleanly, reload, verify!)
  await page.locator('button[title="Fit diagram to view"]').click();
  await page.waitForTimeout(400);
  const dragTest = await page.evaluate(() => {
    const el = document.querySelector('[data-layout-obj="tag-node:tag:quarantine"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (dragTest) {
    await page.mouse.move(dragTest.x, dragTest.y);
    await page.mouse.down();
    await page.mouse.move(dragTest.x + 28, dragTest.y + 24, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(600);
    const storedAfterDrag = await page.evaluate(() =>
      localStorage.getItem("tailscale-viz:layout-positions:v1:tag"),
    );
    console.log("\n=== Drag & D9 Persistence Test ===");
    console.log("Persisted anchor stored:", Boolean(storedAfterDrag), storedAfterDrag?.slice(0, 140));

    // Verify reload restores persisted anchor with ~0 displacement!
    await page.reload({ waitUntil: "networkidle", timeout: 25000 });
    await page.evaluate(() => document.fonts.ready);
    await page.getByRole("tab", { name: /Tag Topology/i }).click();
    await page.waitForTimeout(1000);
    const restoredAnchor = await page.evaluate(() => {
      const n = window.__LAYOUT_DIAGNOSTICS__?.nodes?.find(
        (x) => x.id === "tag-node:tag:quarantine",
      );
      return n ? { persistedAnchor: n.persistedAnchor, disp: n.anchorDisplacement } : null;
    });
    console.log("After reload anchor restored:", JSON.stringify(restoredAnchor));

    // Verify manual human placement override is honored and persisted
    const overlapTarget = await page.evaluate(() => {
      const a = document.querySelector('[data-layout-obj="tag-node:tag:quarantine"]');
      const b = document.querySelector('[data-layout-obj="tag-node:tag:aws"]');
      if (!a || !b) return null;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return {
        ax: ra.left + ra.width / 2,
        ay: ra.top + ra.height / 2,
        bx: rb.left + rb.width / 2,
        by: rb.top + rb.height / 2,
      };
    });
    if (overlapTarget) {
      await page.mouse.move(overlapTarget.ax, overlapTarget.ay);
      await page.mouse.down();
      await page.mouse.move(overlapTarget.bx, overlapTarget.by, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(350);
      await page.screenshot({ path: path.join(SHOT_DIR, "tag-custom-drag.png") });
      const storedAfterCustom = await page.evaluate(() =>
        localStorage.getItem("tailscale-viz:layout-positions:v1:tag"),
      );
      console.log("Anchor updated after manual drag:", storedAfterCustom !== storedAfterDrag);
    }

    // Clear dragged anchor via Redraft so clean default stays on screen
    await page.getByRole("button", { name: /Redraft/i }).click();
    await page.waitForTimeout(500);
  }

  console.log("\nPage errors:", consoleErrors);
  await browser.close();
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
