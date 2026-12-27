/**
 * Versioned data contracts shared across local service, storage, diff engine,
 * recorder, isolation runners, MCP adapter, and desktop conversation panel.
 */

export const CONTRACT_VERSION = "1.0.0" as const;

export type CheckpointOrigin = "observed" | "reconstructed";

export type CheckpointCompleteness =
  | "captured"
  | "reconstructed"
  | "partial"
  | "source_only"
  | "failed"
  | "recording_gap";

export type CheckpointCause =
  | "code_edit"
  | "navigation"
  | "interaction"
  | "data_refresh"
  | "manual"
  | "unknown";

export type ChangeKind =
  | "added"
  | "removed"
  | "moved"
  | "content_changed"
  | "style_changed";

export type EditScope =
  | "selected_instance"
  | "section"
  | "component"
  | "global_style";

export type IsolationBackend =
  | "windows_appcontainer"
  | "macos_seatbelt"
  | "linux_bwrap"
  | "docker";

export type CoverageStatus = "observed" | "missing" | "untested" | "failed";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PrivacyRule {
  id: string;
  projectId: string;
  kind: "page" | "selector" | "region" | "source_glob" | "test_data_allow";
  pattern: string;
  region?: Rect;
  routePattern?: string;
  enabled: boolean;
  createdAt: string;
}

export interface ProjectRecord {
  projectId: string;
  displayName: string;
  workspacePaths: string[];
  hasGit: boolean;
  branchOrWorktree?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppRecord {
  appId: string;
  projectId: string;
  name: string;
  rootDir: string;
  framework: string;
  devUrl?: string;
  startCommand?: string;
  detectionSource: "manifest" | "html" | "port" | "manual";
  active: boolean;
}

export interface MonitoringSpan {
  spanId: string;
  projectId: string;
  appId?: string;
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  reconnectCount: number;
  reason?: string;
}

export interface ElementNode {
  nodeId: string;
  tag: string;
  testId?: string;
  domId?: string;
  role?: string;
  ariaLabel?: string;
  textSnippet: string;
  ancestorPath: string[];
  siblingContext?: string;
  selector: string;
  bounds: Rect;
  computedStyles?: Record<string, string>;
  sourceHint?: {
    file?: string;
    line?: number;
    column?: number;
    componentName?: string;
    confidence: "high" | "medium" | "low";
  };
}

export interface EvidenceMetadata {
  route: string;
  url: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  scroll: { x: number; y: number };
  frameId: string;
  capturedAt: string;
  sourceRevision?: string;
  layoutDrifted: boolean;
  movingRegions: Rect[];
  redactionsApplied: number;
}

export interface CheckpointRecord {
  checkpointId: string;
  seq: number;
  projectId: string;
  appId: string;
  sessionId: string;
  timestamp: string;
  origin: CheckpointOrigin;
  completeness: CheckpointCompleteness;
  cause: CheckpointCause;
  sourceManifestHash?: string;
  dependencyManifestHash?: string;
  buildOutputManifestHash?: string;
  screenshotHash?: string;
  thumbnailHash?: string;
  stitchedScreenshotHash?: string;
  elementMapHash?: string;
  evidence?: EvidenceMetadata;
  warnings: string[];
  gapInterval?: { from: string; to: string; droppedCount: number };
}

export interface ChangeItem {
  changeId: string;
  section: string;
  kind: ChangeKind;
  summary: string;
  confidence: number;
  ambiguous?: boolean;
  beforeNodeId?: string;
  afterNodeId?: string;
  beforeBounds?: Rect;
  afterBounds?: Rect;
  shiftDelta?: { dx: number; dy: number };
  sourceHint?: ElementNode["sourceHint"];
}

export interface DiffResult {
  version: typeof CONTRACT_VERSION;
  diffId: string;
  projectId: string;
  beforeCheckpointId: string;
  afterCheckpointId: string;
  generatedAt: string;
  changes: ChangeItem[];
  pixelDiffRatio: number;
  uncertainMatches: string[];
  coverage: Array<{
    route: string;
    viewport: string;
    status: CoverageStatus;
    reason?: string;
  }>;
}

export interface SelectedTargetItem {
  element: ElementNode;
  scope: EditScope;
}

export interface SelectionContext {
  projectId: string;
  appId: string;
  checkpointId: string;
  compareBeforeCheckpointId?: string;
  element: ElementNode;
  targets?: SelectedTargetItem[];
  scope: EditScope;
  note?: string;
  excludedCount: number;
  attachedAt: string;
}

export interface HookEventPayload {
  eventId: string;
  hookEventName: string;
  sessionId?: string;
  turnId?: string;
  workspacePath?: string;
  toolName?: string;
  timestamp: string;
  raw?: Record<string, unknown>;
}

export interface IsolationCheckResult {
  backend: IsolationBackend;
  available: boolean;
  canEditCopy: boolean;
  blockedOriginalWrite: boolean;
  blockedExternalSecretRead: boolean;
  blockedProdNetwork: boolean;
  cleanedUpProcessesAndPorts: boolean;
  previewUrl?: string;
  durationMs: number;
  logs: string[];
  error?: string;
}

export interface IsolationRunnerRequest {
  runId: string;
  projectRoot: string;
  copyDir: string;
  command: string[];
  cwdRelative?: string;
  env?: Record<string, string>;
  allowLocalhostPort?: number;
  timeoutMs?: number;
  canaryOriginalFile?: string;
  canarySecretFile?: string;
  canaryBlockedUrl?: string;
}

export interface IsolationRunnerResult {
  runId: string;
  backend: IsolationBackend;
  reason: string;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  previewEndpoint?: string;
  durationMs: number;
  cleanedUp: boolean;
}

export interface PanelSessionState {
  projectId?: string;
  beforeCheckpointId?: string;
  afterCheckpointId?: string;
  selectedChangeId?: string;
  navigatorScrollTop: number;
  pendingDecisions: Record<string, "accept" | "reject" | "pending">;
  browserHandoffUrl?: string;
  embedBlocked?: boolean;
}

export interface PipeRequest {
  id: string;
  method:
    | "ping"
    | "shutdown"
    | "status"
    | "register_project"
    | "record_hook"
    | "list_hooks"
    | "record_tab_event"
    | "list_tab_events"
    | "list_checkpoints"
    | "auto_connect"
    | "capture_page"
    | "pause_capture"
    | "allow_session_origin"
    | "compare_checkpoints"
    | "restore_checkpoint"
    | "keep_checkpoint"
    | "verify_ui"
    | "get_panel_state"
    | "set_panel_state"
    | "attach_selection"
    | "get_last_selection"
    | "request_browser_handoff";
  params?: Record<string, unknown>;
}

export interface PipeResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export function getDefaultPipePath(): string {
  const user = (process.env.USERNAME || process.env.USER || "default").replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\vcr-service-${user}`;
  }
  return `/tmp/vcr-service-${user}.sock`;
}

export function getDefaultStoreDir(): string {
  if (process.env.VCR_STORE_DIR) {
    return process.env.VCR_STORE_DIR;
  }
  const localAppData =
    process.env.LOCALAPPDATA ||
    process.env.XDG_DATA_HOME ||
    `${process.env.USERPROFILE || process.env.HOME || "."}/.local/share`;
  return `${localAppData}\\VisualChangeReview`;
}
