import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EditScope, IsolationBackend } from "@vcr/contracts";
import type { ApplyReceiptRecord, DurableHistoryStore } from "@vcr/store";
import { runIsolated } from "./index.js";

export interface ProposalEditUnit {
  id: string;
  section: string;
  description: string;
  relPath: string;
  targetText: string;
  replacementText: string;
  affectsScope: EditScope;
  dependsOn?: string[];
  dependencyReason?: string;
}

export interface ProposalBuildResult {
  proposalId: string;
  projectId: string;
  projectRoot: string;
  baseRevision: string;
  baseFileHashes: Record<string, string>;
  baseGitIndexTree?: string;
  scope: EditScope;
  editUnits: ProposalEditUnit[];
  acceptedIds: string[];
  previewRevision: string;
  previewFileHashes?: Record<string, string>;
  previewCopyDir: string;
  runnerBackend: IsolationBackend;
  runnerReason: string;
  outOfScopeWarnings: string[];
  verificationPassed: boolean;
  verificationOutput: string;
  status: "pending" | "approved" | "applied" | "rejected" | "stale" | "failed";
}

export class StaleApprovalError extends Error {
  constructor(
    message: string,
    readonly driftedFiles: string[],
  ) {
    super(message);
    this.name = "StaleApprovalError";
  }
}

export class UnseenRevisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnseenRevisionError";
  }
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".vcr-tmp",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".wrangler",
  "out",
  "coverage",
  ".cache",
  "vendor",
]);

function hashBuffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function computeRevisionHash(fileHashes: Record<string, string>): string {
  const sortedKeys = Object.keys(fileHashes).sort();
  return crypto
    .createHash("sha256")
    .update(sortedKeys.map((k) => `${k}:${fileHashes[k]}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
}

function readGitIndexTree(absRoot: string): string | undefined {
  if (!fs.existsSync(path.join(absRoot, ".git"))) return undefined;
  try {
    return execFileSync("git", ["write-tree"], {
      cwd: absRoot,
      encoding: "utf8",
    }).trim();
  } catch {
    return undefined;
  }
}

export function inventoryWorkspace(projectRoot: string): {
  fileHashes: Record<string, string>;
  revisionHash: string;
  gitIndexTree?: string;
} {
  const absRoot = path.resolve(projectRoot);
  const fileHashes: Record<string, string> = {};

  function walk(dir: string, relBase: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        fileHashes[rel] = hashBuffer(fs.readFileSync(full));
      }
    }
  }
  walk(absRoot, "");

  return {
    fileHashes,
    revisionHash: computeRevisionHash(fileHashes),
    gitIndexTree: readGitIndexTree(absRoot),
  };
}

function copyWorkspaceToDisposable(projectRoot: string, copyDir: string): void {
  const absRoot = path.resolve(projectRoot);
  fs.mkdirSync(copyDir, { recursive: true });

  function copyWalk(src: string, dst: string): void {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const srcPath = path.join(src, entry.name);
      const dstPath = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        copyWalk(srcPath, dstPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_FICLONE);
      }
    }
  }
  copyWalk(absRoot, copyDir);
}

/**
 * Expands a reviewer's chosen edit IDs to include required dependencies and returns
 * explanatory dependency groups.
 */
export function resolveDependentSelection(
  allUnits: ProposalEditUnit[],
  requestedIds: string[],
): {
  resolvedIds: string[];
  autoIncludedDependencies: Array<{ unitId: string; requiredBy: string; reason: string }>;
} {
  const byId = new Map(allUnits.map((u) => [u.id, u]));
  const selected = new Set<string>(requestedIds.filter((id) => byId.has(id)));
  const autoIncluded: Array<{ unitId: string; requiredBy: string; reason: string }> = [];

  let changed = true;
  while (changed) {
    changed = false;
    for (const id of Array.from(selected)) {
      const unit = byId.get(id);
      for (const depId of unit?.dependsOn ?? []) {
        if (byId.has(depId) && !selected.has(depId)) {
          selected.add(depId);
          autoIncluded.push({
            unitId: depId,
            requiredBy: id,
            reason:
              unit?.dependencyReason ||
              `Unit "${id}" requires "${depId}" so the rebuilt preview remains functional.`,
          });
          changed = true;
        }
      }
    }
  }

  return { resolvedIds: Array.from(selected), autoIncludedDependencies: autoIncluded };
}

const SCOPE_RANK: Record<EditScope, number> = {
  selected_instance: 1,
  section: 2,
  component: 3,
  global_style: 4,
};

/**
 * Builds or rebuilds a proposal subset inside a strictly isolated disposable copy
 * (Windows AppContainer or Docker). Zero writes ever touch projectRoot.
 */
export async function buildProposalInIsolation(
  store: DurableHistoryStore,
  params: {
    proposalId?: string;
    projectId: string;
    projectRoot: string;
    scope: EditScope;
    editUnits: ProposalEditUnit[];
    acceptedIds?: string[];
    preferredBackend?: IsolationBackend;
    allowSwitch?: boolean;
    verifyScript?: string;
  },
): Promise<ProposalBuildResult> {
  const proposalId = params.proposalId || `prop_${crypto.randomBytes(6).toString("hex")}`;
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(proposalId)) throw new Error("Invalid proposal ID");
  const inv = inventoryWorkspace(params.projectRoot);
  const ids = new Set(params.editUnits.map(unit => unit.id));
  if (ids.size !== params.editUnits.length || params.acceptedIds?.some(id => !ids.has(id)))
    throw new Error("Unknown or duplicate edit ID");
  for (const unit of params.editUnits) {
    if (!Object.hasOwn(inv.fileHashes, unit.relPath) || !unit.targetText || unit.relPath === ".vcr-apply-preview.mjs")
      throw new Error("Edits require an existing project file and a nonempty target");
    if (unit.dependsOn?.some(id => !ids.has(id))) throw new Error("Missing edit dependency");
  }
  const requested = params.acceptedIds ?? params.editUnits.map((u) => u.id);
  const { resolvedIds } = resolveDependentSelection(params.editUnits, requested);
  const selectedUnits = params.editUnits.filter((u) => resolvedIds.includes(u.id));

  if (!selectedUnits.length) throw new Error("Choose at least one edit");

  // Detect any edit unit whose declared effect exceeds the reviewer's authorized scope
  const outOfScopeWarnings: string[] = [];
  for (const unit of selectedUnits) {
    if (SCOPE_RANK[unit.affectsScope] > SCOPE_RANK[params.scope]) {
      outOfScopeWarnings.push(
        `Edit "${unit.id}" (${unit.description}) affects "${unit.affectsScope}", which exceeds authorized scope "${params.scope}". Explicit scope expansion required.`,
      );
    }
  }

  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), `vcr-prop-${proposalId}-`));
  copyWorkspaceToDisposable(params.projectRoot, copyDir);

  // Write an isolated patch-and-verify script INSIDE the disposable copy, then execute ONLY inside the sandbox!
  const runnerScript = `
import fs from "node:fs";
import path from "node:path";

const edits = ${JSON.stringify(selectedUnits)};
for (const edit of edits) {
  const target = path.resolve(process.cwd(), edit.relPath);
  const content = fs.readFileSync(target, "utf8");
  if (!content.includes(edit.targetText)) {
    console.error("TARGET_NOT_FOUND:" + edit.id + ":" + edit.relPath);
    process.exit(10);
  }
  if (content.indexOf(edit.targetText) !== content.lastIndexOf(edit.targetText)) {
    console.error("AMBIGUOUS_TARGET:" + edit.id);
    process.exit(11);
  }
  const updated = content.replace(edit.targetText, () => edit.replacementText);
  fs.writeFileSync(target, updated, "utf8");
}
${params.verifyScript || 'console.log("ISOLATED_VERIFY_OK");'}
`;
  const scriptName = ".vcr-apply-preview.mjs";
  fs.writeFileSync(path.join(copyDir, scriptName), runnerScript, "utf8");

  const runRes = await runIsolated(
    {
      runId: `${proposalId}-${Date.now()}`,
      projectRoot: params.projectRoot,
      copyDir,
      command: ["node", scriptName],
      timeoutMs: 30000,
    },
    {
      preferred: params.preferredBackend ?? "windows_appcontainer",
      allowSwitch: params.allowSwitch ?? true,
    },
  );

  // Remove helper script from copy before hashing preview revision
  try {
    fs.unlinkSync(path.join(copyDir, scriptName));
  } catch {
    // ignore
  }

  const verificationPassed = runRes.exitCode === 0 && !runRes.timedOut;
  const previewInv = inventoryWorkspace(copyDir);
  const now = new Date().toISOString();

  const result: ProposalBuildResult = {
    proposalId,
    projectId: params.projectId,
    projectRoot: path.resolve(params.projectRoot),
    baseRevision: inv.revisionHash,
    baseFileHashes: inv.fileHashes,
    baseGitIndexTree: inv.gitIndexTree,
    scope: params.scope,
    editUnits: params.editUnits,
    acceptedIds: resolvedIds,
    previewRevision: previewInv.revisionHash,
    previewFileHashes: previewInv.fileHashes,
    previewCopyDir: copyDir,
    runnerBackend: runRes.backend,
    runnerReason: runRes.reason,
    outOfScopeWarnings,
    verificationPassed,
    verificationOutput: `${runRes.stdout}\n${runRes.stderr}`.trim(),
    status: verificationPassed ? "pending" : "failed",
  };

  store.saveProposal({
    proposalId,
    projectId: params.projectId,
    baseRevision: inv.revisionHash,
    selectionJson: JSON.stringify({ scope: params.scope }),
    scope: params.scope,
    changesJson: JSON.stringify(params.editUnits),
    dependencyGroupsJson: JSON.stringify(
      params.editUnits.filter((u) => (u.dependsOn?.length ?? 0) > 0),
    ),
    selectedIdsJson: JSON.stringify(resolvedIds),
    previewRevision: previewInv.revisionHash,
    runnerBackend: runRes.backend,
    runnerReason: runRes.reason,
    status: result.status,
    createdAt: now,
    updatedAt: now,
  });

  return result;
}

/**
 * Rejects a proposal cleanly: deletes the disposable copy and marks rejected with ZERO writes to projectRoot.
 */
export function rejectProposal(
  store: DurableHistoryStore,
  proposal: ProposalBuildResult,
): { rejected: boolean } {
  try {
    fs.rmSync(proposal.previewCopyDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  const existing = store.getProposal(proposal.proposalId);
  if (existing) {
    store.saveProposal({
      ...existing,
      status: "rejected",
      updatedAt: new Date().toISOString(),
    });
  }
  return { rejected: true };
}

/**
 * Applies an explicitly approved previewRevision to the working project with:
 * - Idempotency by operationId (repeat apply returns existing receipt without writing again)
 * - Unseen/failed preview guard (never applies unverified or mismatched revision)
 * - External drift check on all touched files (rejects stale approval, preserves newer work)
 * - Write journal + recovery backup copies (auto-rolls back on simulated/real mid-apply crash)
 * - Git index preservation check
 * - Decoupled post-apply capture callback (failed capture does NOT re-apply patch)
 */
export async function applyApprovedProposal(
  store: DurableHistoryStore,
  proposal: ProposalBuildResult,
  approval: {
    operationId: string;
    approvedPreviewRevision: string;
    explicitlyApprovedScopeExpansion?: boolean;
    simulateCrashAfterFileIndex?: number;
    postApplyCapture?: () => Promise<string>;
  },
): Promise<{
  receipt: ApplyReceiptRecord;
  replayedExistingReceipt: boolean;
  postCaptureNeedsRetry: boolean;
}> {
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(approval.operationId)) throw new Error("Invalid operation ID");
  // 1. Idempotency check
  const existingReceipt = store.getApplyReceipt(approval.operationId);
  if (existingReceipt) {
    if (existingReceipt.proposalId !== proposal.proposalId || existingReceipt.projectId !== proposal.projectId ||
        approval.approvedPreviewRevision !== proposal.previewRevision)
      throw new UnseenRevisionError("Operation ID already used for a different approval.");
    return {
      receipt: existingReceipt,
      replayedExistingReceipt: true,
      postCaptureNeedsRetry: !existingReceipt.postCaptureCheckpointId,
    };
  }

  // 2. Never apply a failed or unseen revision
  if (!proposal.verificationPassed || proposal.status === "failed") {
    throw new UnseenRevisionError(
      `Proposal ${proposal.proposalId} preview failed verification; refusing to apply unseen revision.`,
    );
  }
  if (approval.approvedPreviewRevision !== proposal.previewRevision) {
    throw new UnseenRevisionError(
      `Approved revision ${approval.approvedPreviewRevision} does not match current preview ${proposal.previewRevision}. Rebuild and re-approve.`,
    );
  }
  if (proposal.outOfScopeWarnings.length > 0 && !approval.explicitlyApprovedScopeExpansion) {
    throw new UnseenRevisionError(
      `Proposal has out-of-scope effects (${proposal.outOfScopeWarnings.join("; ")}); explicit scope expansion approval required.`,
    );
  }

  const saved = store.getProposal(proposal.proposalId);
  if (!saved || saved.status !== "pending" || saved.projectId !== proposal.projectId ||
      saved.baseRevision !== proposal.baseRevision || saved.previewRevision !== proposal.previewRevision ||
      saved.scope !== proposal.scope || saved.changesJson !== JSON.stringify(proposal.editUnits) ||
      saved.selectedIdsJson !== JSON.stringify(proposal.acceptedIds)) {
    throw new UnseenRevisionError("This preview is no longer pending or has changed.");
  }
  const touchedRelPaths = Array.from(
    new Set(
      proposal.editUnits
        .filter((u) => proposal.acceptedIds.includes(u.id))
        .map((u) => u.relPath),
    ),
  );

  // 3. Targeted external drift check on touched files + Git index check (avoids full-repo re-hash)
  const driftedFiles: string[] = [];
  for (const rel of touchedRelPaths) {
    const absFile = path.join(proposal.projectRoot, rel);
    if (!Object.hasOwn(proposal.baseFileHashes, rel) || !fs.existsSync(absFile)) {
      driftedFiles.push(rel);
      continue;
    }
    const currentHash = hashBuffer(fs.readFileSync(absFile));
    if (currentHash !== proposal.baseFileHashes[rel]) {
      driftedFiles.push(rel);
    }
  }
  if (driftedFiles.length > 0) {
    const existing = store.getProposal(proposal.proposalId);
    if (existing) {
      store.saveProposal({ ...existing, status: "stale", updatedAt: new Date().toISOString() });
    }
    throw new StaleApprovalError(
      `Working project files drifted during review (${driftedFiles.join(", ")}). Newer work preserved; regenerate proposal in isolation.`,
      driftedFiles,
    );
  }

  const preGitIndexTree = readGitIndexTree(proposal.projectRoot);
  if (preGitIndexTree !== proposal.baseGitIndexTree) {
    throw new StaleApprovalError("Workspace or staged changes differ from the approved baseline.", []);
  }

  // Verify every preview byte that will be installed against the approved preview hashes.
  let expectedPreviewHashes = proposal.previewFileHashes;
  if (!expectedPreviewHashes) {
    const preview = inventoryWorkspace(proposal.previewCopyDir);
    if (preview.revisionHash !== proposal.previewRevision) {
      throw new UnseenRevisionError("Preview contents changed. Rebuild and re-approve.");
    }
    expectedPreviewHashes = preview.fileHashes;
  }

  const verified: Buffer[] = [];
  const verifiedHashes: string[] = [];
  for (const rel of touchedRelPaths) {
    if (!Object.hasOwn(proposal.baseFileHashes, rel) || !Object.hasOwn(expectedPreviewHashes, rel)) {
      throw new UnseenRevisionError("Missing approved project file.");
    }
    const previewFilePath = path.join(proposal.previewCopyDir, rel);
    if (!fs.existsSync(previewFilePath)) {
      throw new UnseenRevisionError("Missing approved preview file.");
    }
    const bytes = fs.readFileSync(previewFilePath);
    const actualHash = hashBuffer(bytes);
    if (actualHash !== expectedPreviewHashes[rel]) {
      throw new UnseenRevisionError("Preview contents changed. Rebuild and re-approve.");
    }
    verified.push(bytes);
    verifiedHashes.push(actualHash);
  }

  // 4. Write recovery journal BEFORE touching any file in projectRoot
  const journalDir = path.join(store.storeDir, "journals", approval.operationId);
  fs.mkdirSync(journalDir, { recursive: true });
  const backups: Array<{ relPath: string; existed: boolean; backupPath: string }> = [];

  for (let i = 0; i < touchedRelPaths.length; i++) {
    const rel = touchedRelPaths[i];
    const origPath = path.join(proposal.projectRoot, rel);
    const backupPath = path.join(journalDir, `backup_${i}.bin`);
    const existed = fs.existsSync(origPath);
    if (existed) {
      fs.copyFileSync(origPath, backupPath);
    }
    backups.push({ relPath: rel, existed, backupPath });
  }
  fs.writeFileSync(
    path.join(journalDir, "journal.json"),
    JSON.stringify({ operationId: approval.operationId, proposalId: proposal.proposalId, backups }, null, 2),
    "utf8",
  );

  let written = 0;
  // 5. Apply approved files from verified previewCopyDir with rollback on crash/error
  try {
    for (let i = 0; i < touchedRelPaths.length; i++) {
      const rel = touchedRelPaths[i];
      const dst = path.join(proposal.projectRoot, rel);
      if (hashBuffer(fs.readFileSync(dst)) !== proposal.baseFileHashes[rel])
        throw new StaleApprovalError("File changed during apply", [rel]);
      const tmpDst = dst + "." + crypto.randomUUID() + ".vcr-apply-tmp";
      try {
        fs.writeFileSync(tmpDst, verified[i], {flag:"wx", mode: fs.statSync(dst).mode});
        fs.renameSync(tmpDst, dst);
        written++;
      } finally {
        fs.rmSync(tmpDst, {force:true});
      }

      if (
        approval.simulateCrashAfterFileIndex !== undefined &&
        i >= approval.simulateCrashAfterFileIndex
      ) {
        throw new Error(`Simulated interrupted apply after writing ${rel}`);
      }
    }
  } catch (err) {
    // Leave files we never wrote alone.
    for (const b of backups.slice(0, written)) {
      const origPath = path.join(proposal.projectRoot, b.relPath);
      if (b.existed && fs.existsSync(b.backupPath)) {
        fs.copyFileSync(b.backupPath, origPath);
      } else if (!b.existed && fs.existsSync(origPath)) {
        fs.unlinkSync(origPath);
      }
    }
    throw err;
  }

  // 6. Compute post-apply revision incrementally + verify Git index preservation
  const postFileHashes: Record<string, string> = { ...proposal.baseFileHashes };
  for (let i = 0; i < touchedRelPaths.length; i++) {
    postFileHashes[touchedRelPaths[i]] = verifiedHashes[i];
  }
  const appliedRevision = computeRevisionHash(postFileHashes);
  const postGitIndexTree = readGitIndexTree(proposal.projectRoot);
  const gitIndexPreserved =
    proposal.baseGitIndexTree === undefined ||
    postGitIndexTree === proposal.baseGitIndexTree;

  // Persist apply receipt BEFORE post-apply capture so a failed capture never triggers a re-apply
  const receipt: ApplyReceiptRecord = {
    operationId: approval.operationId,
    proposalId: proposal.proposalId,
    projectId: proposal.projectId,
    appliedRevision,
    filesTouched: touchedRelPaths,
    gitIndexPreserved,
    appliedAt: new Date().toISOString(),
  };
  store.saveApplyReceipt(receipt);

  const existingProp = store.getProposal(proposal.proposalId);
  if (existingProp) {
    store.saveProposal({ ...existingProp, status: "applied", updatedAt: new Date().toISOString() });
  }

  // Clean up disposable preview copy & journal
  try {
    fs.rmSync(proposal.previewCopyDir, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  } catch {
    // ignore
  }

  // 7. Optional post-apply capture (failure does NOT undo apply or re-apply on retry)
  let postCaptureNeedsRetry = false;
  if (approval.postApplyCapture) {
    try {
      const cpId = await approval.postApplyCapture();
      receipt.postCaptureCheckpointId = cpId;
      store.saveApplyReceipt(receipt);
    } catch {
      postCaptureNeedsRetry = true;
    }
  }

  return { receipt, replayedExistingReceipt: false, postCaptureNeedsRetry };
}
