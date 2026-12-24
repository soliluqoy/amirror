import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { DurableHistoryStore } from "@vcr/store";
import { captureStablePageCheckpoint } from "@vcr/recorder";
import {
  compareCheckpoints,
  mapElementToSource,
  resolveTargetSelection,
} from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

test("Phase 4: long-page tall banner + moved button alignment, duplicate-button strictness, missing baseline, source mapping, worker pixel diff", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase4-"));
  const store = new DurableHistoryStore(path.join(tmpRoot, "store"));
  const fixtureDir = path.join(REPO_ROOT, "fixtures", "checkout-app");
  const port = 4184;

  const serverProc = spawn(process.execPath, [path.join(fixtureDir, "src", "server.mjs")], {
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Fixture start timeout")), 5000);
    serverProc.stdout.on("data", (d) => {
      if (d.toString().includes("listening")) {
        clearTimeout(t);
        resolve();
      }
    });
  });

  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });

    // Before checkpoint (no banner, outline button)
    const beforeCap = await captureStablePageCheckpoint(store, page, {
      projectId: "proj_p4",
      appId: "app_p4",
      sessionId: "sess_p4",
      workspaceRoot: fixtureDir,
      cause: "navigation",
    });

    // After state: insert tall banner at top AND change style of checkout button far below!
    await page.click("#toggle-banner");
    await page.evaluate(() => {
      const btn = document.getElementById("primary-checkout-btn");
      if (btn) {
        btn.classList.remove("btn-outline");
        btn.classList.add("btn-solid");
      }
    });

    const afterCap = await captureStablePageCheckpoint(store, page, {
      projectId: "proj_p4",
      appId: "app_p4",
      sessionId: "sess_p4",
      cause: "code_edit",
      reuseSourceManifestHash: beforeCap.checkpoint.sourceManifestHash,
    });

    const beforePng = store.cas.getBuffer(beforeCap.checkpoint.screenshotHash!);
    const afterPng = store.cas.getBuffer(afterCap.checkpoint.screenshotHash!);
    const beforeDom = store.cas.getJson<{ elements: any[] }>(beforeCap.checkpoint.elementMapHash!);
    const afterDom = store.cas.getJson<{ elements: any[] }>(afterCap.checkpoint.elementMapHash!);

    // 1. Run comparison engine (worker-thread pixel diff + layout-shift-aware matcher + source mapper)
    const { diff, rawDiffPng, baselineMissing } = await compareCheckpoints({
      projectId: "proj_p4",
      beforeCheckpointId: beforeCap.checkpoint.checkpointId,
      afterCheckpointId: afterCap.checkpoint.checkpointId,
      route: "/",
      viewportLabel: "1280x1100",
      beforePng,
      afterPng,
      beforeElements: beforeDom.elements,
      afterElements: afterDom.elements,
      workspaceRoot: fixtureDir,
    });

    assert.equal(baselineMissing, false);
    assert.ok(diff.pixelDiffRatio > 0, "Expected non-zero pixelDiffRatio");
    assert.ok(rawDiffPng && rawDiffPng.length > 100, "Expected raw diff PNG from worker thread");

    // Banner must be classified as ADDED
    const bannerChange = diff.changes.find((c) => c.afterNodeId === "promo-banner");
    assert.ok(bannerChange, "Expected promo-banner change");
    assert.equal(bannerChange.kind, "added");

    // Unchanged Product A card pushed down by banner must be MOVED (NOT style/content changed)
    const cardAChange = diff.changes.find((c) => c.afterNodeId === "product-card-a");
    assert.ok(cardAChange, "Expected product-card-a shift change");
    assert.equal(cardAChange.kind, "moved");
    assert.ok((cardAChange.shiftDelta?.dy ?? 0) > 100, "Expected large positive dy shift from tall banner");

    // Edited button far below banner must be STYLE_CHANGED AND preserve both beforeBounds & afterBounds for alignment
    const btnChange = diff.changes.find((c) => c.afterNodeId === "primary-checkout-btn");
    assert.ok(btnChange, "Expected primary-checkout-btn change");
    assert.equal(btnChange.kind, "style_changed");
    assert.ok(btnChange.beforeBounds && btnChange.afterBounds);
    assert.ok(btnChange.afterBounds.y > btnChange.beforeBounds.y + 100);
    assert.equal(btnChange.sourceHint?.file, "src/server.mjs");

    // 2. Duplicate-button strictness test ("Select Plan" exists on both Product A and Product B)
    const ambiguous = resolveTargetSelection(
      { tag: "button", textSnippet: "Select Plan" },
      afterDom.elements,
    );
    assert.equal(ambiguous.status, "ambiguous");
    assert.equal(ambiguous.candidates.length, 2);

    // 3. Removed element test
    const missingTarget = resolveTargetSelection(
      { tag: "button", testId: "deleted-coupon-btn", textSnippet: "Apply Coupon" },
      afterDom.elements,
    );
    assert.equal(missingTarget.status, "missing");

    // 4. Absent baseline MUST NEVER appear as unchanged
    const noBaseline = await compareCheckpoints({
      projectId: "proj_p4",
      beforeCheckpointId: "chk_offline_source_only",
      afterCheckpointId: afterCap.checkpoint.checkpointId,
      route: "/",
      viewportLabel: "1280x1100",
      afterPng,
      afterElements: afterDom.elements,
    });
    assert.equal(noBaseline.baselineMissing, true);
    assert.equal(noBaseline.diff.coverage[0]?.status, "missing");

    // 5. Source mapping negative test -> region fallback
    const unmapped = mapElementToSource(fixtureDir, {
      tag: "canvas",
      selector: "canvas:nth-of-type(1)",
      textSnippet: "",
    });
    assert.equal(unmapped.mapped, false);
    assert.equal(unmapped.fallbackMode, "region_selection");

    // Write Phase 4 verification report
    const evDir = path.join(REPO_ROOT, "docs", "evidence");
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(
      path.join(evDir, "phase4-diff-report.json"),
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          pixelDiffRatio: diff.pixelDiffRatio,
          totalChangesDetected: diff.changes.length,
          bannerChange,
          movedCardAChange: cardAChange,
          editedCheckoutButtonChange: btnChange,
          duplicateButtonStrictness: {
            status: ambiguous.status,
            candidateCount: ambiguous.candidates.length,
          },
          removedTargetStatus: missingTarget.status,
          absentBaselineCoverageStatus: noBaseline.diff.coverage[0]?.status,
          unmappedCanvasFallback: unmapped.fallbackMode,
        },
        null,
        2,
      ),
      "utf8",
    );
  } finally {
    await browser.close();
    serverProc.kill();
    try { store.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
