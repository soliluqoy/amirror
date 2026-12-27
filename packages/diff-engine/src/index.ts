import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  CONTRACT_VERSION,
  type CoverageStatus,
  type DiffResult,
  type ElementNode,
} from "@vcr/contracts";
import { matchAndDiffElements, resolveTargetSelection } from "./matcher.js";
import { createWorkspaceSourceIndex, mapElementToSource } from "./source-mapper.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, "pixel-worker.js");

export interface CompareCheckpointInput {
  projectId: string;
  beforeCheckpointId: string;
  afterCheckpointId: string;
  route: string;
  viewportLabel: string;
  beforePng?: Buffer;
  afterPng?: Buffer;
  beforeElements?: ElementNode[];
  afterElements?: ElementNode[];
  workspaceRoot?: string;
}

export interface PixelWorkerResult {
  pixelDiffRatio: number;
  diffPixels: number;
  width: number;
  height: number;
  diffPng: Buffer | null;
}

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}

export function runPixelDiffInWorker(
  beforePng: Buffer,
  afterPng: Buffer,
): Promise<PixelWorkerResult> {
  if (beforePng.equals(afterPng)) {
    const { width, height } = readPngDimensions(beforePng);
    return Promise.resolve({
      pixelDiffRatio: 0,
      diffPixels: 0,
      width,
      height,
      diffPng: null,
    });
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, {
      workerData: { beforePng, afterPng },
    });
    worker.on("message", (msg) => {
      resolve({
        ...msg,
        diffPng: msg.diffPng ? Buffer.from(msg.diffPng) : null,
      });
    });
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (code !== 0) reject(new Error(`Pixel diff worker exited with code ${code}`));
    });
  });
}

/**
 * Compares two checkpoints independently of any desktop API.
 * Explicitly flags absent baselines as "missing" — never "unchanged".
 */
export async function compareCheckpoints(
  input: CompareCheckpointInput,
): Promise<{ diff: DiffResult; rawDiffPng: Buffer | null; baselineMissing: boolean }> {
  const now = new Date().toISOString();
  const diffId = `diff_${crypto.randomBytes(6).toString("hex")}`;

  if (!input.beforePng || !input.beforeElements) {
    return {
      baselineMissing: true,
      rawDiffPng: null,
      diff: {
        version: CONTRACT_VERSION,
        diffId,
        projectId: input.projectId,
        beforeCheckpointId: input.beforeCheckpointId,
        afterCheckpointId: input.afterCheckpointId,
        generatedAt: now,
        changes: [],
        pixelDiffRatio: -1,
        uncertainMatches: ["Baseline visual capture is absent; cannot report view as unchanged."],
        coverage: [
          {
            route: input.route,
            viewport: input.viewportLabel,
            status: "missing" as CoverageStatus,
            reason: "Baseline visual evidence unavailable (source_only or uncaptured).",
          },
        ],
      },
    };
  }

  if (!input.afterPng || !input.afterElements) {
    return {
      baselineMissing: false,
      rawDiffPng: null,
      diff: {
        version: CONTRACT_VERSION,
        diffId,
        projectId: input.projectId,
        beforeCheckpointId: input.beforeCheckpointId,
        afterCheckpointId: input.afterCheckpointId,
        generatedAt: now,
        changes: [],
        pixelDiffRatio: -1,
        uncertainMatches: ["After visual capture is absent."],
        coverage: [
          {
            route: input.route,
            viewport: input.viewportLabel,
            status: "failed" as CoverageStatus,
            reason: "After visual evidence missing.",
          },
        ],
      },
    };
  }

  const [pixelResult, domResult] = await Promise.all([
    runPixelDiffInWorker(input.beforePng, input.afterPng),
    Promise.resolve(matchAndDiffElements(input.beforeElements, input.afterElements)),
  ]);

  // Enrich changes with source hints if workspaceRoot provided (read workspace files at most once)
  if (input.workspaceRoot && domResult.changes.length > 0) {
    const afterById = new Map(input.afterElements.map((e) => [e.nodeId, e]));
    const sourceIndex = createWorkspaceSourceIndex(input.workspaceRoot);
    for (const chg of domResult.changes) {
      const node = chg.afterNodeId ? afterById.get(chg.afterNodeId) : undefined;
      if (node) {
        const mapped = mapElementToSource(input.workspaceRoot, node, sourceIndex);
        if (mapped.mapped) {
          chg.sourceHint = {
            file: mapped.file,
            line: mapped.line,
            componentName: mapped.componentName,
            confidence: mapped.confidence === "none" ? "low" : mapped.confidence,
          };
        }
      }
    }
  }

  return {
    baselineMissing: false,
    rawDiffPng: pixelResult.diffPng,
    diff: {
      version: CONTRACT_VERSION,
      diffId,
      projectId: input.projectId,
      beforeCheckpointId: input.beforeCheckpointId,
      afterCheckpointId: input.afterCheckpointId,
      generatedAt: now,
      changes: domResult.changes,
      pixelDiffRatio: Number(pixelResult.pixelDiffRatio.toFixed(6)),
      uncertainMatches: domResult.uncertainMatches,
      coverage: [
        {
          route: input.route,
          viewport: input.viewportLabel,
          status: "observed",
        },
      ],
    },
  };
}

export { matchAndDiffElements, resolveTargetSelection } from "./matcher.js";
export {
  createWorkspaceSourceIndex,
  mapElementToSource,
  type WorkspaceSourceIndex,
} from "./source-mapper.js";
