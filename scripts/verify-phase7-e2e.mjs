/**
 * Phase 7 Personal Desktop Release Qualification — Canonical End-to-End Checkout Scenario
 * Implements the complete scenario from ENGINEERING-BLUEPRINT.md ("First end-to-end test")
 * and IMPLEMENTATION.md Section 7.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { DurableHistoryStore } from "../packages/store/dist/index.js";
import {
  captureOfflineBaseline,
  captureStablePageCheckpoint,
  reconstructOfflineBaseline,
} from "../packages/recorder/dist/index.js";
import { compareCheckpoints, resolveTargetSelection } from "../packages/diff-engine/dist/index.js";
import {
  applyApprovedProposal,
  buildProposalInIsolation,
  inventoryWorkspace,
  rejectProposal,
} from "../packages/isolation/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase7-e2e-"));
const wsDir = path.join(tmpRoot, "checkout-working-project");
const storeDir = path.join(tmpRoot, "central-store");
const backupDir = path.join(tmpRoot, "independent-backup");
const restoredStoreDir = path.join(tmpRoot, "restored-empty-store");

// Copy checkout-app into a real Git working project
fs.cpSync(path.join(REPO_ROOT, "fixtures", "checkout-app"), wsDir, { recursive: true });
fs.writeFileSync(path.join(wsDir, "notes-staged.txt"), "initial committed note\n");
execFileSync("git", ["init"], { cwd: wsDir, stdio: "ignore" });
execFileSync("git", ["config", "user.email", "owner@local.test"], { cwd: wsDir, stdio: "ignore" });
execFileSync("git", ["config", "user.name", "Desktop Owner"], { cwd: wsDir, stdio: "ignore" });
execFileSync("git", ["add", "."], { cwd: wsDir, stdio: "ignore" });
execFileSync("git", ["commit", "-m", "initial checkout app"], { cwd: wsDir, stdio: "ignore" });

// Step 1: Begin with an uncommitted edit + staged work + server stopped!
const serverFile = path.join(wsDir, "src", "server.mjs");
fs.writeFileSync(
  serverFile,
  fs.readFileSync(serverFile, "utf8").replace("VCR Demo Checkout", "VCR Demo Checkout (Uncommitted Header)"),
  "utf8",
);
fs.writeFileSync(path.join(wsDir, "notes-staged.txt"), "staged work that must survive review\n");
execFileSync("git", ["add", "notes-staged.txt"], { cwd: wsDir, stdio: "ignore" });

let store = new DurableHistoryStore(storeDir);
const browser = await chromium.launch({ headless: true });
const projectId = "proj_e2e_checkout";
const appId = "app_e2e_checkout";
const now = new Date().toISOString();

store.upsertProject({
  projectId,
  displayName: "E2E Checkout Project",
  workspacePaths: [wsDir],
  hasGit: true,
  createdAt: now,
  updatedAt: now,
});
store.savePrivacyRule({
  id: "e2e-hide-address",
  projectId,
  kind: "selector",
  pattern: '[data-testid="customer-address"]',
  enabled: true,
  createdAt: now,
});

let appProc = null;

async function startCheckoutServer(port) {
  if (appProc) {
    appProc.kill();
    await new Promise((r) => setTimeout(r, 200));
  }
  appProc = spawn(process.execPath, [serverFile], {
    cwd: wsDir,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Checkout server start timeout")), 6000);
    appProc.stdout.on("data", (d) => {
      if (d.toString().includes("listening")) {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

try {
  // Step 2: Preserve offline source before first edit
  const offlineCp = captureOfflineBaseline(store, {
    projectId,
    appId,
    sessionId: "chat-1",
    workspaceRoot: wsDir,
  });
  assert.equal(offlineCp.completeness, "source_only");

  // Reconstruct offline starting point in isolation with distinct `reconstructed` label
  const recon = await reconstructOfflineBaseline(store, browser, {
    sourceCheckpointId: offlineCp.checkpointId,
    startEntryRelative: "src/server.mjs",
    port: 4201,
  });
  assert.equal(recon.ok, true);

  // Step 3: Start app and capture first rendered checkout
  const port = 4202;
  await startCheckoutServer(port);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });

  const firstRendered = await captureStablePageCheckpoint(store, page, {
    projectId,
    appId,
    sessionId: "chat-1",
    workspaceRoot: wsDir,
    cause: "navigation",
  });

  // Step 4: Ordinary chat coding edit — enable tall banner by default + change primary checkout button from outline to solid!
  let code = fs.readFileSync(serverFile, "utf8");
  code = code.replace(
    'id="promo-banner" class="banner"',
    'id="promo-banner" class="banner visible"',
  );
  code = code.replace(
    'id="primary-checkout-btn" data-testid="primary-checkout-btn" class="btn btn-outline"',
    'id="primary-checkout-btn" data-testid="primary-checkout-btn" class="btn btn-solid"',
  );
  fs.writeFileSync(serverFile, code, "utf8");

  // Restart server to reflect ordinary coding edit & capture
  await startCheckoutServer(port);
  await page.reload({ waitUntil: "networkidle" });
  const afterOrdinaryEdit = await captureStablePageCheckpoint(store, page, {
    projectId,
    appId,
    sessionId: "chat-1",
    workspaceRoot: wsDir,
    cause: "code_edit",
  });

  // Step 5: Open modal -> capture -> close modal -> capture -> refresh price -> capture
  await page.click("#open-modal");
  const modalOpenCp = await captureStablePageCheckpoint(store, page, {
    projectId,
    appId,
    sessionId: "chat-1",
    cause: "interaction",
    reuseSourceManifestHash: afterOrdinaryEdit.checkpoint.sourceManifestHash,
  });

  await page.click("#close-modal");
  const modalCloseCp = await captureStablePageCheckpoint(store, page, {
    projectId,
    appId,
    sessionId: "chat-1",
    cause: "interaction",
    reuseSourceManifestHash: afterOrdinaryEdit.checkpoint.sourceManifestHash,
  });

  await page.click("#refresh-price");
  await page.waitForTimeout(150);
  const latestBeforeRevision = await captureStablePageCheckpoint(store, page, {
    projectId,
    appId,
    sessionId: "chat-1",
    cause: "data_refresh",
    reuseSourceManifestHash: afterOrdinaryEdit.checkpoint.sourceManifestHash,
  });

  // Step 6: Simulate desktop app restart & open project in ANOTHER chat (`chat-2`)
  store.close();
  store = new DurableHistoryStore(storeDir);

  const timeline = store.listCheckpoints(projectId);
  assert.ok(timeline.some((c) => c.completeness === "source_only"));
  assert.ok(timeline.some((c) => c.completeness === "reconstructed" && c.origin === "reconstructed"));
  assert.ok(timeline.some((c) => c.checkpointId === modalOpenCp.checkpoint.checkpointId));
  assert.ok(timeline.some((c) => c.checkpointId === modalCloseCp.checkpoint.checkpointId));

  // Step 7: Compare first rendered checkout with latest checkout
  const beforeDom = store.cas.getJson(firstRendered.checkpoint.elementMapHash);
  const latestDom = store.cas.getJson(latestBeforeRevision.checkpoint.elementMapHash);
  const { diff } = await compareCheckpoints({
    projectId,
    beforeCheckpointId: firstRendered.checkpoint.checkpointId,
    afterCheckpointId: latestBeforeRevision.checkpoint.checkpointId,
    route: "/",
    viewportLabel: "1280x1100",
    beforePng: store.cas.getBuffer(firstRendered.checkpoint.screenshotHash),
    afterPng: store.cas.getBuffer(latestBeforeRevision.checkpoint.screenshotHash),
    beforeElements: beforeDom.elements,
    afterElements: latestDom.elements,
    workspaceRoot: wsDir,
  });

  const bannerDiff = diff.changes.find((c) => c.afterNodeId === "promo-banner");
  const cardADiff = diff.changes.find((c) => c.afterNodeId === "product-card-a");
  const btnDiff = diff.changes.find((c) => c.afterNodeId === "primary-checkout-btn");
  const priceBDiff = diff.changes.find((c) => c.afterNodeId === "price-b");

  assert.equal(bannerDiff?.kind, "added");
  assert.equal(cardADiff?.kind, "moved");
  assert.equal(btnDiff?.kind, "style_changed");
  assert.equal(priceBDiff?.kind, "content_changed");

  // Step 8: Select old primary checkout button, request outline back, reject typography, approve combined preview!
  const targetRes = resolveTargetSelection(
    { tag: "button", testId: "primary-checkout-btn", textSnippet: "Checkout Now" },
    latestDom.elements,
  );
  assert.equal(targetRes.status, "matched");

  const editUnits = [
    {
      id: "restore-outline",
      section: "Checkout Actions",
      description: "Restore btn-outline on primary-checkout-btn",
      relPath: "src/server.mjs",
      targetText: 'id="primary-checkout-btn" data-testid="primary-checkout-btn" class="btn btn-solid"',
      replacementText: 'id="primary-checkout-btn" data-testid="primary-checkout-btn" class="btn btn-outline"',
      affectsScope: "selected_instance",
    },
    {
      id: "unwanted-typography",
      section: "Global Typography",
      description: "Change global body font-family",
      relPath: "src/server.mjs",
      targetText: "font-family: system-ui, -apple-system, Segoe UI, sans-serif;",
      replacementText: "font-family: Georgia, serif;",
      affectsScope: "global_style",
    },
  ];

  // Rebuild chosen subset (ONLY restore-outline) in Windows AppContainer isolation
  const partialProposal = await buildProposalInIsolation(store, {
    projectId,
    projectRoot: wsDir,
    scope: "selected_instance",
    editUnits,
    acceptedIds: ["restore-outline"],
    preferredBackend: "windows_appcontainer",
  });
  assert.equal(partialProposal.verificationPassed, true);

  // Apply approved combined preview
  const applyRes = await applyApprovedProposal(store, partialProposal, {
    operationId: "e2e-apply-outline-only",
    approvedPreviewRevision: partialProposal.previewRevision,
    postApplyCapture: async () => {
      await startCheckoutServer(port);
      await page.reload({ waitUntil: "networkidle" });
      const finalCap = await captureStablePageCheckpoint(store, page, {
        projectId,
        appId,
        sessionId: "chat-2",
        workspaceRoot: wsDir,
        cause: "code_edit",
      });
      return finalCap.checkpoint.checkpointId;
    },
  });
  assert.equal(applyRes.receipt.gitIndexPreserved, true);
  assert.ok(applyRes.receipt.postCaptureCheckpointId);

  // Verify final source: outline restored, typography untouched, uncommitted header intact, staged file intact, other buttons & price logic intact!
  const finalCode = fs.readFileSync(serverFile, "utf8");
  assert.ok(finalCode.includes('id="primary-checkout-btn" data-testid="primary-checkout-btn" class="btn btn-outline"'));
  assert.ok(finalCode.includes("font-family: system-ui, -apple-system, Segoe UI, sans-serif;"));
  assert.ok(finalCode.includes("VCR Demo Checkout (Uncommitted Header)"));
  assert.ok(finalCode.includes('id="buy-a" data-testid="checkout-btn-a" class="btn btn-outline"'));
  assert.ok(finalCode.includes('id="buy-b" data-testid="checkout-btn-b" class="btn btn-outline"'));
  assert.ok(finalCode.includes("livePriceB = Number((livePriceB + 5).toFixed(2))"));
  assert.equal(fs.readFileSync(path.join(wsDir, "notes-staged.txt"), "utf8"), "staged work that must survive review\n");

  // Step 9: Repeat with a rejected canvas edit -> verify ZERO files changed!
  const invBeforeReject = inventoryWorkspace(wsDir);
  const rejectedProposal = await buildProposalInIsolation(store, {
    projectId,
    projectRoot: wsDir,
    scope: "selected_instance",
    editUnits: [
      {
        id: "reject-me",
        section: "Header",
        description: "Change brand title",
        relPath: "src/server.mjs",
        targetText: "VCR Demo Checkout (Uncommitted Header)",
        replacementText: "SHOULD NEVER APPEAR",
        affectsScope: "selected_instance",
      },
    ],
    preferredBackend: "docker",
  });
  rejectProposal(store, rejectedProposal);
  assert.deepEqual(inventoryWorkspace(wsDir), invBeforeReject);

  // Step 10: Export backup, disconnect original store & workspace, restore into empty store, and compare first vs final!
  const exp = store.exportProject(projectId, backupDir);
  store.close();
  fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });

  const restoredStore = new DurableHistoryStore(restoredStoreDir);
  const restored = restoredStore.restoreProject(backupDir);
  assert.equal(restored.checkpointCount, exp.checkpointCount);
  assert.equal(restoredStore.verifyIntegrity().missingBlobs.length, 0);

  const restoredTimeline = restoredStore.listCheckpoints(projectId);
  const restoredFirst = restoredTimeline.find((c) => c.checkpointId === firstRendered.checkpoint.checkpointId);
  const restoredFinal = restoredTimeline.find((c) => c.checkpointId === applyRes.receipt.postCaptureCheckpointId);
  assert.ok(restoredFirst && restoredFinal);

  // Confirm outline is back on primary-checkout-btn in the restored final visual capture!
  const restoredFinalDom = restoredStore.cas.getJson(restoredFinal.elementMapHash);
  const finalBtnNode = restoredFinalDom.elements.find((e) => e.testId === "primary-checkout-btn");
  assert.ok(finalBtnNode, "Final checkout button should exist in restored capture");
  assert.equal(
    finalBtnNode.computedStyles?.backgroundColor,
    "rgba(0, 0, 0, 0)",
    "Restored final button must have transparent outline background (not solid fill)",
  );

  // Confirm excluded customer address stayed absent even in restored backup!
  assert.equal(
    JSON.stringify(restoredFinalDom).includes("742 Evergreen Terrace"),
    false,
    "Excluded customer address must stay absent in restored backup",
  );

  const breakdown = restoredStore.getStorageBreakdown();
  restoredStore.close();

  const summary = {
    timestamp: new Date().toISOString(),
    passed: true,
    stepsVerified: {
      offlineUncommittedStartPreserved: true,
      offlineBaselineReconstructedSeparately: true,
      ordinaryChatEditCaptured: true,
      modalOpenClosePreservedInTimeline: true,
      livePriceRefreshCaptured: true,
      restartAndReopenInSecondChat: true,
      diffDistinguishedBannerMovedCardEditedButtonAndPrice: true,
      partialAcceptanceOutlineRestoredTypographyRejected: true,
      otherButtonsPriceLogicUncommittedHeaderAndStagedWorkIntact: true,
      rejectedProposalZeroWrites: true,
      independentBackupExportAndEmptyStoreRestoreVerified: true,
      privacyExclusionHeldInRestoredBackup: true,
    },
    checkpointCountInRestoredStore: restoredTimeline.length,
    applyReceipt: applyRes.receipt,
    restoredStorageBreakdownBytes: breakdown,
  };

  const outPath = path.join(REPO_ROOT, "docs", "evidence", "phase7-e2e-report.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser.close();
  if (appProc) appProc.kill();
  try { store.close(); } catch {}
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
