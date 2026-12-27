import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  getDefaultStoreDir,
  type AppRecord,
  type CheckpointRecord,
  type DiffResult,
  type MonitoringSpan,
  type PrivacyRule,
  type ProjectRecord,
} from "@vcr/contracts";
import {
  ContentAddressedBlobStore,
  StoreDiskFullError,
  type BlobCategory,
} from "./cas.js";

export interface FileManifestEntry {
  relPath: string;
  hash: string;
  size: number;
  mtimeMs: number;
}

export interface SnapshotManifest {
  kind: "source" | "dependency" | "build_output" | "test_data";
  entries: FileManifestEntry[];
  skippedFiles: Array<{ relPath: string; reason: string; replayImpact: string }>;
  envMeta?: Record<string, string>;
  createdAt: string;
}

export interface StorageBreakdown {
  source: number;
  dependencies: number;
  frames: number;
  metadata: number;
  totalUniqueBytes: number;
  objectCount: number;
}

export interface ProposalStoreRecord {
  proposalId: string;
  projectId: string;
  baseRevision: string;
  selectionJson: string;
  scope: string;
  changesJson: string;
  dependencyGroupsJson: string;
  selectedIdsJson: string;
  previewRevision: string;
  runnerBackend: string;
  runnerReason: string;
  status: "pending" | "approved" | "applied" | "rejected" | "stale" | "failed";
  createdAt: string;
  updatedAt: string;
}

export interface ApplyReceiptRecord {
  operationId: string;
  proposalId: string;
  projectId: string;
  appliedRevision: string;
  filesTouched: string[];
  gitIndexPreserved: boolean;
  appliedAt: string;
  postCaptureCheckpointId?: string;
}

export class DurableHistoryStore {
  readonly storeDir: string;
  readonly dbPath: string;
  readonly cas: ContentAddressedBlobStore;
  private db: DatabaseSync;
  private txDepth = 0;

  constructor(storeDir?: string) {
    this.storeDir = path.resolve(storeDir || getDefaultStoreDir());
    fs.mkdirSync(this.storeDir, { recursive: true });
    this.dbPath = path.join(this.storeDir, "history.sqlite");
    this.cas = new ContentAddressedBlobStore(this.storeDir);
    this.cas.reconcileTmpFiles();

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth += 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        workspace_paths_json TEXT NOT NULL,
        has_git INTEGER NOT NULL,
        branch_or_worktree TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS apps (
        app_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        root_dir TEXT NOT NULL,
        framework TEXT NOT NULL,
        dev_url TEXT,
        start_command TEXT,
        detection_source TEXT NOT NULL,
        active INTEGER NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(project_id)
      );

      CREATE TABLE IF NOT EXISTS monitoring_spans (
        span_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        app_id TEXT,
        session_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        reconnect_count INTEGER NOT NULL DEFAULT 0,
        reason TEXT
      );

      CREATE TABLE IF NOT EXISTS privacy_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        pattern TEXT NOT NULL,
        region_json TEXT,
        route_pattern TEXT,
        enabled INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blob_catalog (
        hash TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS manifests (
        manifest_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        origin TEXT NOT NULL,
        completeness TEXT NOT NULL,
        cause TEXT NOT NULL,
        source_manifest_hash TEXT,
        dependency_manifest_hash TEXT,
        build_output_manifest_hash TEXT,
        screenshot_hash TEXT,
        thumbnail_hash TEXT,
        stitched_screenshot_hash TEXT,
        element_map_hash TEXT,
        evidence_json TEXT,
        warnings_json TEXT NOT NULL,
        gap_interval_json TEXT,
        replay_meta_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_project_seq
        ON checkpoints(project_id, seq);

      CREATE INDEX IF NOT EXISTS idx_checkpoints_project_app_seq
        ON checkpoints(project_id, app_id, seq);

      CREATE INDEX IF NOT EXISTS idx_apps_project_id
        ON apps(project_id);

      CREATE INDEX IF NOT EXISTS idx_privacy_rules_project_id
        ON privacy_rules(project_id);

      CREATE INDEX IF NOT EXISTS idx_monitoring_spans_project_id
        ON monitoring_spans(project_id);

      CREATE TABLE IF NOT EXISTS diffs (
        diff_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        before_checkpoint_id TEXT NOT NULL,
        after_checkpoint_id TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_diffs_project_id
        ON diffs(project_id);

      CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        base_revision TEXT NOT NULL,
        selection_json TEXT NOT NULL,
        scope TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        dependency_groups_json TEXT NOT NULL,
        selected_ids_json TEXT NOT NULL,
        preview_revision TEXT NOT NULL,
        runner_backend TEXT NOT NULL,
        runner_reason TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS apply_receipts (
        operation_id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        applied_revision TEXT NOT NULL,
        files_touched_json TEXT NOT NULL,
        git_index_preserved INTEGER NOT NULL,
        applied_at TEXT NOT NULL,
        post_capture_checkpoint_id TEXT
      );
    `);
  }

  putBlob(data: Buffer, category: BlobCategory): string {
    const res = this.cas.putBuffer(data);
    if (!res.existed) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO blob_catalog (hash, category, size, created_at) VALUES (?, ?, ?, ?)`,
        )
        .run(res.hash, category, res.size, new Date().toISOString());
    }
    return res.hash;
  }

  putJsonBlob(value: unknown, category: BlobCategory): string {
    return this.putBlob(Buffer.from(JSON.stringify(value), "utf8"), category);
  }

  putManifest(manifest: SnapshotManifest): string {
    const cat: BlobCategory =
      manifest.kind === "dependency" ? "dependencies" : "metadata";
    const hash = this.putJsonBlob(manifest, cat);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO manifests (manifest_hash, kind, created_at) VALUES (?, ?, ?)`,
      )
      .run(hash, manifest.kind, manifest.createdAt);
    return hash;
  }

  getManifest(hash: string): SnapshotManifest {
    return this.cas.getJson<SnapshotManifest>(hash);
  }

  upsertProject(project: ProjectRecord): void {
    const existing = this.getProject(project.projectId);
    const mergedPaths = Array.from(
      new Set([...(existing?.workspacePaths ?? []), ...project.workspacePaths]),
    );
    this.db
      .prepare(
        `INSERT INTO projects (project_id, display_name, workspace_paths_json, has_git, branch_or_worktree, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           display_name = excluded.display_name,
           workspace_paths_json = excluded.workspace_paths_json,
           has_git = excluded.has_git,
           branch_or_worktree = excluded.branch_or_worktree,
           updated_at = excluded.updated_at`,
      )
      .run(
        project.projectId,
        project.displayName,
        JSON.stringify(mergedPaths),
        project.hasGit ? 1 : 0,
        project.branchOrWorktree ?? null,
        existing?.createdAt ?? project.createdAt,
        new Date().toISOString(),
      );
  }

  getProject(projectId: string): ProjectRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM projects WHERE project_id = ?`)
      .get(projectId) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      projectId: row.project_id,
      displayName: row.display_name,
      workspacePaths: JSON.parse(row.workspace_paths_json),
      hasGit: Boolean(row.has_git),
      branchOrWorktree: row.branch_or_worktree ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM projects ORDER BY updated_at DESC`)
      .all() as Record<string, any>[];
    return rows.map((row) => ({
      projectId: row.project_id,
      displayName: row.display_name,
      workspacePaths: JSON.parse(row.workspace_paths_json),
      hasGit: Boolean(row.has_git),
      branchOrWorktree: row.branch_or_worktree ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  upsertApp(app: AppRecord): void {
    this.db
      .prepare(
        `INSERT INTO apps (app_id, project_id, name, root_dir, framework, dev_url, start_command, detection_source, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET
           name = excluded.name,
           root_dir = excluded.root_dir,
           framework = excluded.framework,
           dev_url = excluded.dev_url,
           start_command = excluded.start_command,
           active = excluded.active`,
      )
      .run(
        app.appId,
        app.projectId,
        app.name,
        app.rootDir,
        app.framework,
        app.devUrl ?? null,
        app.startCommand ?? null,
        app.detectionSource,
        app.active ? 1 : 0,
      );
  }

  listApps(projectId?: string): AppRecord[] {
    const rows = (
      projectId
        ? this.db.prepare(`SELECT * FROM apps WHERE project_id = ?`).all(projectId)
        : this.db.prepare(`SELECT * FROM apps`).all()
    ) as Record<string, any>[];
    return rows.map((row) => ({
      appId: row.app_id,
      projectId: row.project_id,
      name: row.name,
      rootDir: row.root_dir,
      framework: row.framework,
      devUrl: row.dev_url ?? undefined,
      startCommand: row.start_command ?? undefined,
      detectionSource: row.detection_source,
      active: Boolean(row.active),
    }));
  }

  recordMonitoringSpan(span: MonitoringSpan): void {
    this.db
      .prepare(
        `INSERT INTO monitoring_spans (span_id, project_id, app_id, session_id, started_at, ended_at, reconnect_count, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(span_id) DO UPDATE SET
           ended_at = excluded.ended_at,
           reconnect_count = excluded.reconnect_count,
           reason = excluded.reason`,
      )
      .run(
        span.spanId,
        span.projectId,
        span.appId ?? null,
        span.sessionId,
        span.startedAt,
        span.endedAt ?? null,
        span.reconnectCount,
        span.reason ?? null,
      );
  }

  listMonitoringSpans(projectId: string): MonitoringSpan[] {
    const rows = this.db
      .prepare(`SELECT * FROM monitoring_spans WHERE project_id = ? ORDER BY started_at ASC`)
      .all(projectId) as Record<string, any>[];
    return rows.map((r) => ({
      spanId: r.span_id,
      projectId: r.project_id,
      appId: r.app_id ?? undefined,
      sessionId: r.session_id,
      startedAt: r.started_at,
      endedAt: r.ended_at ?? undefined,
      reconnectCount: r.reconnect_count,
      reason: r.reason ?? undefined,
    }));
  }

  savePrivacyRule(rule: PrivacyRule): void {
    this.db
      .prepare(
        `INSERT INTO privacy_rules (id, project_id, kind, pattern, region_json, route_pattern, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           pattern = excluded.pattern,
           region_json = excluded.region_json,
           route_pattern = excluded.route_pattern,
           enabled = excluded.enabled`,
      )
      .run(
        rule.id,
        rule.projectId,
        rule.kind,
        rule.pattern,
        rule.region ? JSON.stringify(rule.region) : null,
        rule.routePattern ?? null,
        rule.enabled ? 1 : 0,
        rule.createdAt,
      );
  }

  listPrivacyRules(projectId: string): PrivacyRule[] {
    const rows = this.db
      .prepare(`SELECT * FROM privacy_rules WHERE project_id = ? ORDER BY created_at ASC`)
      .all(projectId) as Record<string, any>[];
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      kind: r.kind,
      pattern: r.pattern,
      region: r.region_json ? JSON.parse(r.region_json) : undefined,
      routePattern: r.route_pattern ?? undefined,
      enabled: Boolean(r.enabled),
      createdAt: r.created_at,
    }));
  }

  getProjectCheckpointStats(): Array<{
    projectId: string;
    appId: string;
    checkpointCount: number;
    latestTimestamp: string;
    latestUrl?: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT
           c.project_id,
           c.app_id,
           agg.cnt AS checkpoint_count,
           c.timestamp AS latest_timestamp,
           c.evidence_json AS latest_evidence_json
         FROM (
           SELECT project_id, app_id, COUNT(*) AS cnt, MAX(seq) AS max_seq
           FROM checkpoints
           GROUP BY project_id, app_id
         ) agg
         JOIN checkpoints c
           ON c.project_id = agg.project_id
          AND c.app_id = agg.app_id
          AND c.seq = agg.max_seq`,
      )
      .all() as Array<Record<string, any>>;
    return rows.map((r) => {
      let latestUrl: string | undefined;
      if (r.latest_evidence_json) {
        try {
          const ev = JSON.parse(r.latest_evidence_json);
          if (typeof ev?.url === "string") latestUrl = ev.url;
        } catch {
          // ignore malformed evidence
        }
      }
      return {
        projectId: r.project_id,
        appId: r.app_id,
        checkpointCount: Number(r.checkpoint_count ?? 0),
        latestTimestamp: r.latest_timestamp,
        latestUrl,
      };
    });
  }

  checkpointCount(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM checkpoints").get()?.n ?? 0);
  }

  nextCheckpointSeq(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM checkpoints WHERE project_id = ?`)
      .get(projectId) as { max_seq: number };
    return (row?.max_seq ?? 0) + 1;
  }

  /**
   * Publishes a checkpoint inside an explicit SQLite transaction only AFTER all referenced
   * CAS objects have been durably written and verified.
   */
  saveCheckpoint(
    checkpoint: CheckpointRecord,
    replayMeta?: Record<string, unknown>,
  ): CheckpointRecord {
    const requiredHashes = [
      checkpoint.sourceManifestHash,
      checkpoint.dependencyManifestHash,
      checkpoint.buildOutputManifestHash,
      checkpoint.screenshotHash,
      checkpoint.thumbnailHash,
      checkpoint.stitchedScreenshotHash,
      checkpoint.elementMapHash,
    ].filter((h): h is string => Boolean(h));

    for (const h of requiredHashes) {
      if (!this.cas.has(h)) {
        throw new Error(`Cannot publish checkpoint ${checkpoint.checkpointId}: missing CAS blob ${h}`);
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO checkpoints (
            checkpoint_id, seq, project_id, app_id, session_id, timestamp, origin,
            completeness, cause, source_manifest_hash, dependency_manifest_hash,
            build_output_manifest_hash, screenshot_hash, thumbnail_hash,
            stitched_screenshot_hash, element_map_hash, evidence_json,
            warnings_json, gap_interval_json, replay_meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(checkpoint_id) DO UPDATE SET
            origin = excluded.origin,
            completeness = excluded.completeness,
            screenshot_hash = excluded.screenshot_hash,
            thumbnail_hash = excluded.thumbnail_hash,
            stitched_screenshot_hash = excluded.stitched_screenshot_hash,
            element_map_hash = excluded.element_map_hash,
            evidence_json = excluded.evidence_json,
            warnings_json = excluded.warnings_json`,
        )
        .run(
          checkpoint.checkpointId,
          checkpoint.seq,
          checkpoint.projectId,
          checkpoint.appId,
          checkpoint.sessionId,
          checkpoint.timestamp,
          checkpoint.origin,
          checkpoint.completeness,
          checkpoint.cause,
          checkpoint.sourceManifestHash ?? null,
          checkpoint.dependencyManifestHash ?? null,
          checkpoint.buildOutputManifestHash ?? null,
          checkpoint.screenshotHash ?? null,
          checkpoint.thumbnailHash ?? null,
          checkpoint.stitchedScreenshotHash ?? null,
          checkpoint.elementMapHash ?? null,
          checkpoint.evidence ? JSON.stringify(checkpoint.evidence) : null,
          JSON.stringify(checkpoint.warnings ?? []),
          checkpoint.gapInterval ? JSON.stringify(checkpoint.gapInterval) : null,
          replayMeta ? JSON.stringify(replayMeta) : null,
        );
      this.db.exec("COMMIT");
      return checkpoint;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getCheckpoint(checkpointId: string): (CheckpointRecord & { replayMeta?: Record<string, unknown> }) | null {
    const row = this.db
      .prepare(`SELECT * FROM checkpoints WHERE checkpoint_id = ?`)
      .get(checkpointId) as Record<string, any> | undefined;
    if (!row) return null;
    return this.rowToCheckpoint(row);
  }

  listCheckpoints(
    projectId: string,
    filter?: { cause?: string; completeness?: string; appId?: string },
  ): Array<CheckpointRecord & { replayMeta?: Record<string, unknown> }> {
    const clauses = ["project_id = ?"];
    const args: any[] = [projectId];
    if (filter?.cause) {
      clauses.push("cause = ?");
      args.push(filter.cause);
    }
    if (filter?.completeness) {
      clauses.push("completeness = ?");
      args.push(filter.completeness);
    }
    if (filter?.appId) {
      clauses.push("app_id = ?");
      args.push(filter.appId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM checkpoints WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`)
      .all(...args) as Record<string, any>[];
    return rows.map((r) => this.rowToCheckpoint(r));
  }

  /**
   * Explicit user-initiated checkpoint deletion.
   * Reclaims ONLY blobs not referenced by any remaining checkpoint or manifest across ALL projects.
   */
  deleteCheckpoint(checkpointId: string): { deleted: boolean; reclaimedBlobs: number } {
    const existing = this.getCheckpoint(checkpointId);
    if (!existing) return { deleted: false, reclaimedBlobs: 0 };

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`DELETE FROM checkpoints WHERE checkpoint_id = ?`).run(checkpointId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const liveRefs = this.collectAllReferencedHashes();
    const toRemove: string[] = [];
    let reclaimedBlobs = 0;
    for (const hash of this.cas.listAllHashes()) {
      if (!liveRefs.has(hash)) {
        if (this.cas.deleteBlob(hash)) {
          reclaimedBlobs += 1;
        }
        toRemove.push(hash);
      }
    }
    if (toRemove.length > 0) {
      this.runInTransaction(() => {
        const delCatalog = this.db.prepare(`DELETE FROM blob_catalog WHERE hash = ?`);
        const delManifest = this.db.prepare(`DELETE FROM manifests WHERE manifest_hash = ?`);
        for (const hash of toRemove) {
          delCatalog.run(hash);
          delManifest.run(hash);
        }
      });
    }
    return { deleted: true, reclaimedBlobs };
  }

  saveDiff(diff: DiffResult): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO diffs (diff_id, project_id, before_checkpoint_id, after_checkpoint_id, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        diff.diffId,
        diff.projectId,
        diff.beforeCheckpointId,
        diff.afterCheckpointId,
        JSON.stringify(diff),
        diff.generatedAt,
      );
  }

  saveProposal(proposal: ProposalStoreRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO proposals (
          proposal_id, project_id, base_revision, selection_json, scope, changes_json,
          dependency_groups_json, selected_ids_json, preview_revision, runner_backend,
          runner_reason, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        proposal.proposalId,
        proposal.projectId,
        proposal.baseRevision,
        proposal.selectionJson,
        proposal.scope,
        proposal.changesJson,
        proposal.dependencyGroupsJson,
        proposal.selectedIdsJson,
        proposal.previewRevision,
        proposal.runnerBackend,
        proposal.runnerReason,
        proposal.status,
        proposal.createdAt,
        proposal.updatedAt,
      );
  }

  getProposal(proposalId: string): ProposalStoreRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM proposals WHERE proposal_id = ?`)
      .get(proposalId) as Record<string, any> | undefined;
    if (!r) return null;
    return {
      proposalId: r.proposal_id,
      projectId: r.project_id,
      baseRevision: r.base_revision,
      selectionJson: r.selection_json,
      scope: r.scope,
      changesJson: r.changes_json,
      dependencyGroupsJson: r.dependency_groups_json,
      selectedIdsJson: r.selected_ids_json,
      previewRevision: r.preview_revision,
      runnerBackend: r.runner_backend,
      runnerReason: r.runner_reason,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  getApplyReceipt(operationId: string): ApplyReceiptRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM apply_receipts WHERE operation_id = ?`)
      .get(operationId) as Record<string, any> | undefined;
    if (!r) return null;
    return {
      operationId: r.operation_id,
      proposalId: r.proposal_id,
      projectId: r.project_id,
      appliedRevision: r.applied_revision,
      filesTouched: JSON.parse(r.files_touched_json),
      gitIndexPreserved: Boolean(r.git_index_preserved),
      appliedAt: r.applied_at,
      postCaptureCheckpointId: r.post_capture_checkpoint_id ?? undefined,
    };
  }

  saveApplyReceipt(receipt: ApplyReceiptRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO apply_receipts (
          operation_id, proposal_id, project_id, applied_revision,
          files_touched_json, git_index_preserved, applied_at, post_capture_checkpoint_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.operationId,
        receipt.proposalId,
        receipt.projectId,
        receipt.appliedRevision,
        JSON.stringify(receipt.filesTouched),
        receipt.gitIndexPreserved ? 1 : 0,
        receipt.appliedAt,
        receipt.postCaptureCheckpointId ?? null,
      );
  }

  getStorageBreakdown(): StorageBreakdown {
    const rows = this.db
      .prepare(`SELECT category, SUM(size) AS bytes, COUNT(*) AS cnt FROM blob_catalog GROUP BY category`)
      .all() as Array<{ category: BlobCategory; bytes: number; cnt: number }>;
    const breakdown: StorageBreakdown = {
      source: 0,
      dependencies: 0,
      frames: 0,
      metadata: 0,
      totalUniqueBytes: 0,
      objectCount: 0,
    };
    for (const r of rows) {
      if (r.category in breakdown) {
        (breakdown as any)[r.category] = Number(r.bytes || 0);
      }
      breakdown.totalUniqueBytes += Number(r.bytes || 0);
      breakdown.objectCount += Number(r.cnt || 0);
    }
    return breakdown;
  }

  verifyIntegrity(): { sqliteOk: boolean; missingBlobs: string[]; corruptBlobs: string[] } {
    const integrity = this.db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    const refs = this.collectAllReferencedHashes();
    const missingBlobs: string[] = [];
    const corruptBlobs: string[] = [];

    for (const hash of refs) {
      if (!this.cas.has(hash)) {
        missingBlobs.push(hash);
      } else {
        try {
          this.cas.getBuffer(hash);
        } catch {
          corruptBlobs.push(hash);
        }
      }
    }
    return {
      sqliteOk: integrity?.integrity_check === "ok",
      missingBlobs,
      corruptBlobs,
    };
  }

  /**
   * Exports ONLY the records and referenced CAS blobs for the chosen project.
   * Zero unrelated project records or blobs are included.
   */
  exportProject(projectId: string, exportDir: string): {
    projectId: string;
    checkpointCount: number;
    blobCount: number;
    exportPath: string;
  } {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);

    const absExport = path.resolve(exportDir);
    fs.mkdirSync(path.join(absExport, "objects"), { recursive: true });

    const apps = this.listApps(projectId);
    const spans = this.listMonitoringSpans(projectId);
    const privacyRules = this.listPrivacyRules(projectId);
    const checkpoints = this.listCheckpoints(projectId);
    const referencedHashes = this.collectReferencedHashesForCheckpoints(checkpoints);

    const blobMeta: Array<{ hash: string; category: string; size: number }> = [];
    for (const hash of referencedHashes) {
      const buf = this.cas.getBuffer(hash);
      const dest = path.join(absExport, "objects", hash.slice(0, 2), hash);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      const row = this.db
        .prepare(`SELECT category, size FROM blob_catalog WHERE hash = ?`)
        .get(hash) as { category: string; size: number } | undefined;
      blobMeta.push({
        hash,
        category: row?.category || "metadata",
        size: row?.size ?? buf.length,
      });
    }

    const bundle = {
      formatVersion: "1.0.0",
      exportedAt: new Date().toISOString(),
      project,
      apps,
      spans,
      privacyRules,
      checkpoints,
      blobs: blobMeta,
    };
    fs.writeFileSync(
      path.join(absExport, "export-manifest.json"),
      JSON.stringify(bundle, null, 2),
      "utf8",
    );

    return {
      projectId,
      checkpointCount: checkpoints.length,
      blobCount: blobMeta.length,
      exportPath: absExport,
    };
  }

  /**
   * Restores a single exported project archive into this store, verifying every SHA-256 digest.
   */
  restoreProject(exportDir: string): {
    projectId: string;
    checkpointCount: number;
    blobCount: number;
  } {
    const absExport = path.resolve(exportDir);
    const manifestPath = path.join(absExport, "export-manifest.json");
    const bundle = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

    for (const b of bundle.blobs as Array<{ hash: string; category: BlobCategory }>) {
      const src = path.join(absExport, "objects", b.hash.slice(0, 2), b.hash);
      const buf = fs.readFileSync(src);
      const actual = crypto.createHash("sha256").update(buf).digest("hex");
      if (actual !== b.hash) {
        throw new Error(`Export blob digest mismatch for ${b.hash}`);
      }
      this.putBlob(buf, b.category);
    }

    this.upsertProject(bundle.project);
    for (const app of bundle.apps) this.upsertApp(app);
    for (const span of bundle.spans) this.recordMonitoringSpan(span);
    for (const rule of bundle.privacyRules) this.savePrivacyRule(rule);
    for (const cp of bundle.checkpoints) {
      const { replayMeta, ...record } = cp;
      this.saveCheckpoint(record, replayMeta);
    }

    return {
      projectId: bundle.project.projectId,
      checkpointCount: bundle.checkpoints.length,
      blobCount: bundle.blobs.length,
    };
  }

  /**
   * Relocates the central store safely: copies DB + objects, verifies every digest and
   * SQLite integrity in destination, and preserves the original until owner deletes it.
   */
  static relocateStore(
    sourceDir: string,
    targetDir: string,
    options?: { simulateInterruptAfterBlobs?: number },
  ): {
    verified: boolean;
    copiedBlobs: number;
    originalPreserved: boolean;
    targetDir: string;
  } {
    const src = new DurableHistoryStore(sourceDir);
    const absTarget = path.resolve(targetDir);
    fs.mkdirSync(absTarget, { recursive: true });
    let copiedBlobs = 0;

    try {
      const allHashes = src.cas.listAllHashes();
      const targetCas = new ContentAddressedBlobStore(absTarget);

      for (const hash of allHashes) {
        if (
          options?.simulateInterruptAfterBlobs !== undefined &&
          copiedBlobs >= options.simulateInterruptAfterBlobs
        ) {
          throw new Error("Simulated interruption during store relocation");
        }
        const buf = src.cas.getBuffer(hash);
        targetCas.putBuffer(buf);
        copiedBlobs += 1;
      }

      // Checkpoint WAL cleanly before copying DB file
      src.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const targetDbTmp = path.join(absTarget, "history.sqlite.tmp");
      fs.copyFileSync(src.dbPath, targetDbTmp);
      fs.renameSync(targetDbTmp, path.join(absTarget, "history.sqlite"));
    } finally {
      src.close();
    }

    const dst = new DurableHistoryStore(absTarget);
    try {
      const check = dst.verifyIntegrity();
      if (!check.sqliteOk || check.missingBlobs.length > 0 || check.corruptBlobs.length > 0) {
        throw new Error(`Relocation integrity failed: ${JSON.stringify(check)}`);
      }
      return {
        verified: true,
        copiedBlobs,
        originalPreserved: fs.existsSync(path.join(path.resolve(sourceDir), "history.sqlite")),
        targetDir: absTarget,
      };
    } finally {
      dst.close();
    }
  }

  private collectAllReferencedHashes(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT source_manifest_hash, dependency_manifest_hash, build_output_manifest_hash,
                screenshot_hash, thumbnail_hash, stitched_screenshot_hash, element_map_hash
         FROM checkpoints`,
      )
      .all() as Record<string, any>[];
    const checkpoints = rows.map((r) => ({
      sourceManifestHash: r.source_manifest_hash ?? undefined,
      dependencyManifestHash: r.dependency_manifest_hash ?? undefined,
      buildOutputManifestHash: r.build_output_manifest_hash ?? undefined,
      screenshotHash: r.screenshot_hash ?? undefined,
      thumbnailHash: r.thumbnail_hash ?? undefined,
      stitchedScreenshotHash: r.stitched_screenshot_hash ?? undefined,
      elementMapHash: r.element_map_hash ?? undefined,
    }));
    return this.collectReferencedHashesForCheckpoints(checkpoints);
  }

  private collectReferencedHashesForCheckpoints(
    checkpoints: Array<
      Pick<
        CheckpointRecord,
        | "sourceManifestHash"
        | "dependencyManifestHash"
        | "buildOutputManifestHash"
        | "screenshotHash"
        | "thumbnailHash"
        | "stitchedScreenshotHash"
        | "elementMapHash"
      >
    >,
  ): Set<string> {
    const refs = new Set<string>();
    const manifestHashes = new Set<string>();

    for (const cp of checkpoints) {
      for (const h of [
        cp.sourceManifestHash,
        cp.dependencyManifestHash,
        cp.buildOutputManifestHash,
      ]) {
        if (h) {
          refs.add(h);
          manifestHashes.add(h);
        }
      }
      for (const h of [
        cp.screenshotHash,
        cp.thumbnailHash,
        cp.stitchedScreenshotHash,
        cp.elementMapHash,
      ]) {
        if (h) refs.add(h);
      }
    }

    for (const mh of manifestHashes) {
      if (this.cas.has(mh)) {
        const m = this.cas.getJson<SnapshotManifest>(mh);
        for (const e of m.entries ?? []) {
          refs.add(e.hash);
        }
      }
    }

    return refs;
  }

  private rowToCheckpoint(
    r: Record<string, any>,
  ): CheckpointRecord & { replayMeta?: Record<string, unknown> } {
    return {
      checkpointId: r.checkpoint_id,
      seq: r.seq,
      projectId: r.project_id,
      appId: r.app_id,
      sessionId: r.session_id,
      timestamp: r.timestamp,
      origin: r.origin,
      completeness: r.completeness,
      cause: r.cause,
      sourceManifestHash: r.source_manifest_hash ?? undefined,
      dependencyManifestHash: r.dependency_manifest_hash ?? undefined,
      buildOutputManifestHash: r.build_output_manifest_hash ?? undefined,
      screenshotHash: r.screenshot_hash ?? undefined,
      thumbnailHash: r.thumbnail_hash ?? undefined,
      stitchedScreenshotHash: r.stitched_screenshot_hash ?? undefined,
      elementMapHash: r.element_map_hash ?? undefined,
      evidence: r.evidence_json ? JSON.parse(r.evidence_json) : undefined,
      warnings: r.warnings_json ? JSON.parse(r.warnings_json) : [],
      gapInterval: r.gap_interval_json ? JSON.parse(r.gap_interval_json) : undefined,
      replayMeta: r.replay_meta_json ? JSON.parse(r.replay_meta_json) : undefined,
    };
  }
}

export { ContentAddressedBlobStore, StoreDiskFullError };
export type { BlobCategory };
export {
  materializeManifestToDir,
  snapshotWorkspaceToStore,
  type WorkspaceSnapshotResult,
} from "./workspace-snapshot.js";
