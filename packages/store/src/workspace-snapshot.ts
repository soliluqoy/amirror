import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PrivacyRule } from "@vcr/contracts";
import type { DurableHistoryStore, FileManifestEntry, SnapshotManifest } from "./index.js";

const DEFAULT_SECRET_PATTERNS = [
  /^\.env($|\.)/i,
  /(^|\/)\.env($|\.)/i,
  /\.(pem|key|p12|pfx|jks)$/i,
  /(^|\/)(credentials|secrets|cookies|session-store)(\.[^/]+)?$/i,
  /(^|\/)prod(uction)?[-_.]?(db|data)\.(sqlite|db|sql)$/i,
];

const GENERATED_SECRET_CONTENT_REGEX =
  /(sk_live_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |EC |)PRIVATE KEY-----|VCR_LEAKED_SECRET_[A-Za-z0-9_-]+)/;

export interface WorkspaceSnapshotResult {
  sourceManifestHash: string;
  dependencyManifestHash?: string;
  buildOutputManifestHash?: string;
  skippedFiles: Array<{ relPath: string; reason: string; replayImpact: string }>;
  replayMeta: Record<string, string>;
  warnings: string[];
}

export function snapshotWorkspaceToStore(
  store: DurableHistoryStore,
  workspaceRoot: string,
  privacyRules: PrivacyRule[] = [],
  options?: { maxDependencyFiles?: number },
): WorkspaceSnapshotResult {
  const absRoot = path.resolve(workspaceRoot);
  const now = new Date().toISOString();
  const warnings: string[] = [];
  const skippedFiles: Array<{ relPath: string; reason: string; replayImpact: string }> = [];

  const sourceEntries: FileManifestEntry[] = [];
  const depEntries: FileManifestEntry[] = [];
  const buildEntries: FileManifestEntry[] = [];

  const sourceGlobs = privacyRules
    .filter((r) => r.enabled && r.kind === "source_glob")
    .map((r) => r.pattern);
  const approvedTestDataGlobs = privacyRules
    .filter((r) => r.enabled && r.kind === "test_data_allow")
    .map((r) => r.pattern);

  const maxDepFiles = options?.maxDependencyFiles ?? 500;
  let depFileCount = 0;

  function walk(dir: string, relBase: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;

      if (entry.name === ".git" || entry.name === ".vcr-tmp") continue;

      if (entry.isDirectory()) {
        if (entry.name === "node_modules") {
          // Capture top-level lock/package metadata inside node_modules up to cap without stalling
          walkDeps(fullPath, relPath);
          continue;
        }
        walk(fullPath, relPath);
        continue;
      }

      if (!entry.isFile()) continue;

      // 1. Default secret/credential/prod-db exclusion
      if (DEFAULT_SECRET_PATTERNS.some((re) => re.test(relPath))) {
        skippedFiles.push({
          relPath,
          reason: "Default privacy exclusion (credentials/secrets/production DB)",
          replayImpact: "Requires local test configuration or mock credentials for replay",
        });
        continue;
      }

      // 2. Manual source exclusion rules
      if (sourceGlobs.some((g) => simpleGlobMatch(relPath, g))) {
        skippedFiles.push({
          relPath,
          reason: "Excluded by user source privacy rule",
          replayImpact: "Excluded file omitted from source snapshot",
        });
        continue;
      }

      // 3. Test data files require explicit approval
      if (
        /(^|\/)(test-data|fixtures\/data|seed-data)\//i.test(relPath) &&
        !approvedTestDataGlobs.some((g) => simpleGlobMatch(relPath, g))
      ) {
        skippedFiles.push({
          relPath,
          reason: "Unapproved local test data file",
          replayImpact: "Approve test data rule to include this fixture in historical replay",
        });
        continue;
      }

      const consistent = readFileConsistently(fullPath);
      if (!consistent) {
        warnings.push(`Could not read stable version of ${relPath} after retries`);
        continue;
      }

      const isBuildOutput =
        /(^|\/)(\.next|dist|build|out)\//.test(relPath);
      const isLockOrManifest =
        /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(relPath);

      // 4. Scan generated build outputs for accidentally embedded secrets (e.g. Next.js env leak)
      if (isBuildOutput && /\.(js|mjs|cjs|html|json|map)$/i.test(relPath)) {
        const textSample = consistent.buf.toString("utf8");
        if (GENERATED_SECRET_CONTENT_REGEX.test(textSample)) {
          skippedFiles.push({
            relPath,
            reason: "Generated bundle contained potential embedded secret/env value",
            replayImpact: "Build output skipped; rebuild from source with safe test env for replay",
          });
          continue;
        }
      }

      if (isBuildOutput) {
        const hash = store.putBlob(consistent.buf, "source");
        buildEntries.push({
          relPath,
          hash,
          size: consistent.buf.length,
          mtimeMs: consistent.mtimeMs,
        });
      } else if (isLockOrManifest) {
        const hash = store.putBlob(consistent.buf, "dependencies");
        depEntries.push({
          relPath,
          hash,
          size: consistent.buf.length,
          mtimeMs: consistent.mtimeMs,
        });
        // Also reference package.json in source manifest for clean reconstruction
        sourceEntries.push({
          relPath,
          hash,
          size: consistent.buf.length,
          mtimeMs: consistent.mtimeMs,
        });
      } else {
        const hash = store.putBlob(consistent.buf, "source");
        sourceEntries.push({
          relPath,
          hash,
          size: consistent.buf.length,
          mtimeMs: consistent.mtimeMs,
        });
      }
    }
  }

  function walkDeps(dir: string, relBase: string): void {
    if (depFileCount >= maxDepFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (depFileCount >= maxDepFiles) break;
      const fullPath = path.join(dir, entry.name);
      const relPath = `${relBase}/${entry.name}`;
      if (entry.isDirectory()) {
        // Record package.json manifests of installed packages quickly
        const pkgFile = path.join(fullPath, "package.json");
        if (fs.existsSync(pkgFile)) {
          const consistent = readFileConsistently(pkgFile);
          if (consistent) {
            const hash = store.putBlob(consistent.buf, "dependencies");
            depEntries.push({
              relPath: `${relPath}/package.json`,
              hash,
              size: consistent.buf.length,
              mtimeMs: consistent.mtimeMs,
            });
            depFileCount += 1;
          }
        }
        if (entry.name.startsWith("@")) {
          walkDeps(fullPath, relPath);
        }
      }
    }
  }

  walk(absRoot, "");

  const replayMeta: Record<string, string> = {
    os: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    nodeVersion: process.version,
    capturedAt: now,
    unsavedEditorBufferLimitation:
      "Snapshot preserves saved files on disk (including uncommitted & untracked files); unsaved editor buffers require IDE integration.",
  };

  const sourceManifest: SnapshotManifest = {
    kind: "source",
    entries: sourceEntries.sort((a, b) => a.relPath.localeCompare(b.relPath)),
    skippedFiles,
    envMeta: replayMeta,
    createdAt: now,
  };
  const sourceManifestHash = store.putManifest(sourceManifest);

  let dependencyManifestHash: string | undefined;
  if (depEntries.length > 0) {
    dependencyManifestHash = store.putManifest({
      kind: "dependency",
      entries: depEntries.sort((a, b) => a.relPath.localeCompare(b.relPath)),
      skippedFiles: [],
      envMeta: replayMeta,
      createdAt: now,
    });
  }

  let buildOutputManifestHash: string | undefined;
  if (buildEntries.length > 0) {
    buildOutputManifestHash = store.putManifest({
      kind: "build_output",
      entries: buildEntries.sort((a, b) => a.relPath.localeCompare(b.relPath)),
      skippedFiles: skippedFiles.filter((s) => s.reason.includes("Generated bundle")),
      envMeta: replayMeta,
      createdAt: now,
    });
  }

  return {
    sourceManifestHash,
    dependencyManifestHash,
    buildOutputManifestHash,
    skippedFiles,
    replayMeta,
    warnings,
  };
}

export function materializeManifestToDir(
  store: DurableHistoryStore,
  manifestHash: string,
  targetDir: string,
): { fileCount: number; missingHashes: string[] } {
  const manifest = store.getManifest(manifestHash);
  const absTarget = path.resolve(targetDir);
  fs.mkdirSync(absTarget, { recursive: true });

  let fileCount = 0;
  const missingHashes: string[] = [];
  for (const entry of manifest.entries) {
    if (!store.cas.has(entry.hash)) {
      missingHashes.push(entry.hash);
      continue;
    }
    const dest = path.join(absTarget, entry.relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, store.cas.getBuffer(entry.hash));
    fileCount += 1;
  }
  return { fileCount, missingHashes };
}

function readFileConsistently(
  filePath: string,
  retries = 3,
): { buf: Buffer; mtimeMs: number } | null {
  for (let i = 0; i < retries; i++) {
    try {
      const before = fs.statSync(filePath);
      const buf = fs.readFileSync(filePath);
      const after = fs.statSync(filePath);
      if (before.mtimeMs === after.mtimeMs && before.size === after.size && buf.length === after.size) {
        return { buf, mtimeMs: after.mtimeMs };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function simpleGlobMatch(filePath: string, glob: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const escaped = glob
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`, "i").test(normalized);
}
