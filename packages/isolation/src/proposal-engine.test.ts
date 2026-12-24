import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DurableHistoryStore } from "@vcr/store";
import {
  StaleApprovalError,
  UnseenRevisionError,
  applyApprovedProposal,
  buildProposalInIsolation,
  inventoryWorkspace,
  rejectProposal,
  resolveDependentSelection,
  type ProposalEditUnit,
} from "./proposal-engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

function createSampleGitWorkspace(baseDir: string): string {
  const ws = path.join(baseDir, "checkout-ws");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, "src", "checkout.html"),
    `<button id="primary-checkout-btn" class="btn btn-solid">Checkout Now</button>\n<p class="subtitle">Standard typography</p>\n`,
  );
  fs.writeFileSync(
    path.join(ws, "src", "styles.css"),
    `.btn-outline { border: 2px solid #38bdf8; background: transparent; }\n.subtitle { font-size: 14px; }\n`,
  );
  fs.writeFileSync(path.join(ws, "src", "staged-work.txt"), "initial committed");

  execFileSync("git", ["init"], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local.test"], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: ws, stdio: "ignore" });

  // Add a staged change AND an untracked file to prove BOTH survive proposal build, rejection, and apply!
  fs.writeFileSync(path.join(ws, "src", "staged-work.txt"), "important staged user work");
  execFileSync("git", ["add", "src/staged-work.txt"], { cwd: ws, stdio: "ignore" });
  fs.writeFileSync(path.join(ws, "src", "untracked-notes.txt"), "keep my untracked file");

  return ws;
}

test("Phase 5: isolated edits (Windows AppContainer + Docker), partial acceptance, scope guard, drift, rollback, idempotency & rejection", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase5-"));
  const store = new DurableHistoryStore(path.join(tmpRoot, "store"));
  const ws = createSampleGitWorkspace(tmpRoot);

  try {
    const beforeInv = inventoryWorkspace(ws);
    const editUnits: ProposalEditUnit[] = [
      {
        id: "edit-outline",
        section: "Checkout Actions",
        description: "Restore outline class on primary checkout button",
        relPath: "src/checkout.html",
        targetText: 'class="btn btn-solid"',
        replacementText: 'class="btn btn-outline"',
        affectsScope: "selected_instance",
      },
      {
        id: "edit-typography",
        section: "Typography",
        description: "Change subtitle font size globally",
        relPath: "src/styles.css",
        targetText: "font-size: 14px;",
        replacementText: "font-size: 18px;",
        affectsScope: "global_style",
      },
    ];

    // 1. Build full proposal on Windows AppContainer -> verify out-of-scope warning surfaced & ZERO writes to working project
    const fullProp = await buildProposalInIsolation(store, {
      projectId: "proj_p5",
      projectRoot: ws,
      scope: "selected_instance",
      editUnits,
      preferredBackend: "windows_appcontainer",
    });
    assert.equal(fullProp.verificationPassed, true);
    assert.equal(fullProp.runnerBackend, "windows_appcontainer");
    assert.equal(fullProp.outOfScopeWarnings.length, 1);
    assert.deepEqual(inventoryWorkspace(ws), beforeInv, "Pending proposal must make ZERO writes to workspace");

    // Refuses to apply out-of-scope edit without explicit scope expansion
    await assert.rejects(
      () =>
        applyApprovedProposal(store, fullProp, {
          operationId: "op-blocked-scope",
          approvedPreviewRevision: fullProp.previewRevision,
        }),
      UnseenRevisionError,
    );

    // 2. Reject full proposal -> verify working project, staged index & untracked file 100% untouched
    rejectProposal(store, fullProp);
    assert.deepEqual(inventoryWorkspace(ws), beforeInv, "Rejected proposal must leave workspace untouched");
    assert.equal(fs.readFileSync(path.join(ws, "src", "untracked-notes.txt"), "utf8"), "keep my untracked file");

    // 3. Dependency grouping check
    const depTest = resolveDependentSelection(
      [
        {
          id: "nav-layout",
          section: "Nav",
          description: "Update nav layout",
          relPath: "src/checkout.html",
          targetText: "a",
          replacementText: "b",
          affectsScope: "section",
          dependsOn: ["mobile-menu-fix"],
          dependencyReason: "New nav height requires mobile drawer offset fix",
        },
        {
          id: "mobile-menu-fix",
          section: "Nav",
          description: "Mobile drawer offset fix",
          relPath: "src/styles.css",
          targetText: "c",
          replacementText: "d",
          affectsScope: "section",
        },
      ],
      ["nav-layout"],
    );
    assert.deepEqual(depTest.resolvedIds.sort(), ["mobile-menu-fix", "nav-layout"]);
    assert.equal(depTest.autoIncludedDependencies.length, 1);

    // 4. Partial acceptance: keep ONLY edit-outline, reject edit-typography -> rebuild subset in Docker!
    const partialProp = await buildProposalInIsolation(store, {
      projectId: "proj_p5",
      projectRoot: ws,
      scope: "selected_instance",
      editUnits,
      acceptedIds: ["edit-outline"],
      preferredBackend: "docker",
    });
    assert.equal(partialProp.verificationPassed, true);
    assert.equal(partialProp.runnerBackend, "docker");
    assert.equal(partialProp.outOfScopeWarnings.length, 0);
    assert.deepEqual(inventoryWorkspace(ws), beforeInv, "Rebuilt partial preview must still make ZERO writes");

    // 5. Simulate failed render/verify -> refuses apply
    const failedProp = await buildProposalInIsolation(store, {
      projectId: "proj_p5",
      projectRoot: ws,
      scope: "selected_instance",
      editUnits,
      acceptedIds: ["edit-outline"],
      preferredBackend: "windows_appcontainer",
      verifyScript: 'console.error("BUILD_FAILED"); process.exit(1);',
    });
    assert.equal(failedProp.verificationPassed, false);
    await assert.rejects(
      () =>
        applyApprovedProposal(store, failedProp, {
          operationId: "op-failed-preview",
          approvedPreviewRevision: failedProp.previewRevision,
        }),
      UnseenRevisionError,
    );
    rejectProposal(store, failedProp);

    // 6. Simulate external file drift during review -> rejects stale approval & preserves user's new work!
    const userEditContent =
      fs.readFileSync(path.join(ws, "src", "checkout.html"), "utf8") + "<!-- newer user edit -->\n";
    fs.writeFileSync(path.join(ws, "src", "checkout.html"), userEditContent, "utf8");
    await assert.rejects(
      () =>
        applyApprovedProposal(store, partialProp, {
          operationId: "op-stale",
          approvedPreviewRevision: partialProp.previewRevision,
        }),
      StaleApprovalError,
    );
    assert.ok(
      fs.readFileSync(path.join(ws, "src", "checkout.html"), "utf8").includes("newer user edit"),
      "Newer user work must survive stale approval rejection",
    );
    rejectProposal(store, partialProp);

    // 7. Regenerate proposal against latest files (preserving newer user edit!)
    const freshProp = await buildProposalInIsolation(store, {
      projectId: "proj_p5",
      projectRoot: ws,
      scope: "selected_instance",
      editUnits,
      acceptedIds: ["edit-outline"],
      preferredBackend: "windows_appcontainer",
    });
    assert.equal(freshProp.verificationPassed, true);

    const preview = path.join(freshProp.previewCopyDir, "src", "checkout.html");
    const originalPreview = fs.readFileSync(preview);
    fs.appendFileSync(preview, "unreviewed content");
    await assert.rejects(() => applyApprovedProposal(store, freshProp, {
      operationId: "op-modified-preview", approvedPreviewRevision: freshProp.previewRevision,
    }), UnseenRevisionError);
    fs.writeFileSync(preview, originalPreview);
    await assert.rejects(() => buildProposalInIsolation(store, {
      projectId: "proj_p5", projectRoot: ws, scope: "selected_instance",
      editUnits: [{...editUnits[0], relPath: "../outside.html"}],
    }), /existing project file/);

    // 8. Simulate interrupted apply -> journal rolls back cleanly!
    const preCrashInv = inventoryWorkspace(ws);
    await assert.rejects(() =>
      applyApprovedProposal(store, freshProp, {
        operationId: "op-crash-rollback",
        approvedPreviewRevision: freshProp.previewRevision,
        simulateCrashAfterFileIndex: 0,
      }),
    );
    assert.deepEqual(
      inventoryWorkspace(ws),
      preCrashInv,
      "Interrupted apply must roll back cleanly via journal",
    );

    // 9. Apply approved partial revision cleanly, with simulated post-apply capture failure
    const applyRes = await applyApprovedProposal(store, freshProp, {
      operationId: "op-approve-final",
      approvedPreviewRevision: freshProp.previewRevision,
      postApplyCapture: async () => {
        throw new Error("Simulated post-apply capture failure");
      },
    });
    assert.equal(applyRes.replayedExistingReceipt, false);
    assert.equal(applyRes.postCaptureNeedsRetry, true);
    assert.equal(applyRes.receipt.gitIndexPreserved, true);

    // Verify exact partial result: outline restored, typography untouched, newer user edit preserved, staged & untracked intact!
    const finalHtml = fs.readFileSync(path.join(ws, "src", "checkout.html"), "utf8");
    const finalCss = fs.readFileSync(path.join(ws, "src", "styles.css"), "utf8");
    assert.ok(finalHtml.includes('class="btn btn-outline"'));
    assert.ok(finalHtml.includes("newer user edit"));
    assert.ok(finalCss.includes("font-size: 14px;"), "Rejected typography change must NOT be applied");
    assert.equal(fs.readFileSync(path.join(ws, "src", "staged-work.txt"), "utf8"), "important staged user work");
    assert.equal(fs.readFileSync(path.join(ws, "src", "untracked-notes.txt"), "utf8"), "keep my untracked file");

    // 10. Repeat approval with same operationId returns existing receipt idempotently (zero re-apply!)
    const repeatRes = await applyApprovedProposal(store, freshProp, {
      operationId: "op-approve-final",
      approvedPreviewRevision: freshProp.previewRevision,
    });
    assert.equal(repeatRes.replayedExistingReceipt, true);
    assert.equal(repeatRes.receipt.operationId, "op-approve-final");

    // Write Phase 5 evidence report
    const evDir = path.join(REPO_ROOT, "docs", "evidence");
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(
      path.join(evDir, "phase5-isolation-apply-report.json"),
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          zeroWritesBeforeApproval: true,
          zeroWritesOnRejection: true,
          runnersVerified: ["windows_appcontainer", "docker"],
          outOfScopeBlocked: true,
          dependencyGroupingVerified: true,
          partialAcceptanceKeptOutlineRejectedTypography: true,
          staleDriftRejectedAndUserWorkPreserved: true,
          interruptedApplyRolledBack: true,
          gitIndexPreserved: applyRes.receipt.gitIndexPreserved,
          duplicateApprovalIdempotent: repeatRes.replayedExistingReceipt,
          postApplyCaptureRetryWithoutReapply: applyRes.postCaptureNeedsRetry,
          applyReceipt: applyRes.receipt,
        },
        null,
        2,
      ),
      "utf8",
    );
  } finally {
    try { store.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
