import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DurableHistoryStore,
  StoreDiskFullError,
  materializeManifestToDir,
  snapshotWorkspaceToStore,
} from "./index.js";

test("Phase 3: cross-project dedup, safe delete, ENOSPC, crash reconciliation, relocation, export & restore", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-store-test-"));
  const storeDir = path.join(root, "central-store");
  const projADir = path.join(root, "proj-a");
  const projBDir = path.join(root, "proj-b");

  try {
    // Prepare two projects sharing identical large dependency/style files + a secret & leaked bundle
    fs.mkdirSync(path.join(projADir, "src"), { recursive: true });
    fs.mkdirSync(path.join(projADir, "dist"), { recursive: true });
    fs.mkdirSync(path.join(projBDir, "src"), { recursive: true });

    const sharedLib = "export const shared = " + "X".repeat(8192) + ";\n";
    fs.writeFileSync(path.join(projADir, "package.json"), JSON.stringify({ name: "proj-a" }));
    fs.writeFileSync(path.join(projADir, "src", "shared.js"), sharedLib);
    fs.writeFileSync(path.join(projADir, "src", "app.js"), "console.log('A v1');");
    fs.writeFileSync(path.join(projADir, ".env"), "API_SECRET=do-not-save");
    fs.writeFileSync(path.join(projADir, "dist", "bundle.js"), "const k='VCR_LEAKED_SECRET_123';");

    fs.writeFileSync(path.join(projBDir, "package.json"), JSON.stringify({ name: "proj-b" }));
    fs.writeFileSync(path.join(projBDir, "src", "shared.js"), sharedLib);
    fs.writeFileSync(path.join(projBDir, "src", "app.js"), "console.log('B v1');");

    // Simulate an orphan temp file left by a prior crash
    fs.mkdirSync(path.join(storeDir, "tmp"), { recursive: true });
    fs.writeFileSync(path.join(storeDir, "tmp", "orphan-crash.tmp"), "partial-garbage");

    const store = new DurableHistoryStore(storeDir);
    assert.equal(fs.existsSync(path.join(storeDir, "tmp", "orphan-crash.tmp")), false);

    const now = new Date().toISOString();
    store.upsertProject({
      projectId: "proj_A",
      displayName: "Project A",
      workspacePaths: [projADir],
      hasGit: false,
      createdAt: now,
      updatedAt: now,
    });
    store.upsertProject({
      projectId: "proj_B",
      displayName: "Project B",
      workspacePaths: [projBDir],
      hasGit: false,
      createdAt: now,
      updatedAt: now,
    });
    store.savePrivacyRule({
      id: "rule-1",
      projectId: "proj_A",
      kind: "selector",
      pattern: '[data-testid="customer-address"]',
      enabled: true,
      createdAt: now,
    });

    const snapA1 = snapshotWorkspaceToStore(store, projADir);
    assert.ok(snapA1.skippedFiles.some((f) => f.relPath === ".env"));
    assert.ok(snapA1.skippedFiles.some((f) => f.relPath === "dist/bundle.js"));

    const frameA1 = store.putBlob(Buffer.from("PNG-FRAME-A1"), "frames");
    store.saveCheckpoint(
      {
        checkpointId: "cp-a-1",
        seq: store.nextCheckpointSeq("proj_A"),
        projectId: "proj_A",
        appId: "app_a",
        sessionId: "chat-1",
        timestamp: now,
        origin: "observed",
        completeness: "captured",
        cause: "code_edit",
        sourceManifestHash: snapA1.sourceManifestHash,
        dependencyManifestHash: snapA1.dependencyManifestHash,
        screenshotHash: frameA1,
        warnings: [],
      },
      snapA1.replayMeta,
    );

    // Second checkpoint for Project A (different app.js, same shared.js)
    fs.writeFileSync(path.join(projADir, "src", "app.js"), "console.log('A v2');");
    const snapA2 = snapshotWorkspaceToStore(store, projADir);
    const frameA2 = store.putBlob(Buffer.from("PNG-FRAME-A2"), "frames");
    store.saveCheckpoint(
      {
        checkpointId: "cp-a-2",
        seq: store.nextCheckpointSeq("proj_A"),
        projectId: "proj_A",
        appId: "app_a",
        sessionId: "chat-2",
        timestamp: now,
        origin: "observed",
        completeness: "captured",
        cause: "manual",
        sourceManifestHash: snapA2.sourceManifestHash,
        dependencyManifestHash: snapA2.dependencyManifestHash,
        screenshotHash: frameA2,
        warnings: [],
      },
      snapA2.replayMeta,
    );

    // Checkpoint for Project B sharing identical shared.js
    const snapB1 = snapshotWorkspaceToStore(store, projBDir);
    const frameB1 = store.putBlob(Buffer.from("PNG-FRAME-B1"), "frames");
    store.saveCheckpoint(
      {
        checkpointId: "cp-b-1",
        seq: store.nextCheckpointSeq("proj_B"),
        projectId: "proj_B",
        appId: "app_b",
        sessionId: "chat-3",
        timestamp: now,
        origin: "observed",
        completeness: "captured",
        cause: "code_edit",
        sourceManifestHash: snapB1.sourceManifestHash,
        dependencyManifestHash: snapB1.dependencyManifestHash,
        screenshotHash: frameB1,
        warnings: [],
      },
      snapB1.replayMeta,
    );

    // Verify ENOSPC simulation preserves earlier history & does not prune
    store.cas.setSimulateDiskFull(true);
    assert.throws(() => store.putBlob(Buffer.from("SHOULD-FAIL"), "frames"), StoreDiskFullError);
    store.cas.setSimulateDiskFull(false);
    assert.equal(store.listCheckpoints("proj_A").length, 2);
    assert.equal(store.listCheckpoints("proj_B").length, 1);

    // Delete cp-a-1 and verify cp-a-2 AND cp-b-1 (sharing shared.js) still open & pass integrity
    const del = store.deleteCheckpoint("cp-a-1");
    assert.equal(del.deleted, true);
    assert.ok(del.reclaimedBlobs >= 1);
    const integrityAfterDel = store.verifyIntegrity();
    assert.equal(integrityAfterDel.sqliteOk, true);
    assert.deepEqual(integrityAfterDel.missingBlobs, []);
    assert.deepEqual(integrityAfterDel.corruptBlobs, []);

    // Verify shared.js in Project B is still readable & materializable
    const matDir = path.join(root, "materialized-b");
    const mat = materializeManifestToDir(store, snapB1.sourceManifestHash, matDir);
    assert.equal(mat.missingHashes.length, 0);
    assert.equal(fs.readFileSync(path.join(matDir, "src", "shared.js"), "utf8"), sharedLib);

    // Export Project A ONLY and restore into an empty store with original dirs deleted
    const exportDir = path.join(root, "export-proj-a");
    const exp = store.exportProject("proj_A", exportDir);
    assert.equal(exp.checkpointCount, 1);
    store.close();

    // Disconnect original project directories before restore
    fs.rmSync(projADir, { recursive: true, force: true });
    fs.rmSync(projBDir, { recursive: true, force: true });

    const freshStoreDir = path.join(root, "fresh-restored-store");
    const freshStore = new DurableHistoryStore(freshStoreDir);
    const restored = freshStore.restoreProject(exportDir);
    assert.equal(restored.projectId, "proj_A");
    assert.equal(restored.checkpointCount, 1);
    assert.equal(freshStore.listProjects().length, 1);
    assert.equal(freshStore.getProject("proj_B"), null); // zero unrelated records
    assert.equal(freshStore.listPrivacyRules("proj_A").length, 1);
    assert.equal(freshStore.verifyIntegrity().missingBlobs.length, 0);
    freshStore.close();

    // Test interrupted relocation preserves original store intact
    const badRelocDir = path.join(root, "reloc-interrupted");
    assert.throws(() =>
      DurableHistoryStore.relocateStore(storeDir, badRelocDir, { simulateInterruptAfterBlobs: 1 }),
    );
    const originalCheck = new DurableHistoryStore(storeDir);
    assert.equal(originalCheck.verifyIntegrity().sqliteOk, true);
    assert.equal(originalCheck.listCheckpoints("proj_A").length, 1);
    assert.equal(originalCheck.listCheckpoints("proj_B").length, 1);
    originalCheck.close();

    // Test full safe relocation
    const goodRelocDir = path.join(root, "reloc-success");
    const reloc = DurableHistoryStore.relocateStore(storeDir, goodRelocDir);
    assert.equal(reloc.verified, true);
    assert.equal(reloc.originalPreserved, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
