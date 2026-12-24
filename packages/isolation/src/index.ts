import type {
  IsolationBackend,
  IsolationRunnerRequest,
  IsolationRunnerResult,
} from "@vcr/contracts";
import { isDockerAvailable, runInDockerContainer } from "./docker-runner.js";
import {
  isLinuxBwrapAvailable,
  isMacosSeatbeltAvailable,
  runInLinuxBwrap,
  runInMacosSeatbelt,
} from "./unix-sandbox.js";
import { ensureAppContainerHelperBuilt, runInWindowsAppContainer } from "./windows-appcontainer.js";

export interface RunnerSelection {
  backend: IsolationBackend;
  reason: string;
}

function defaultNativeBackend(): IsolationBackend {
  if (process.platform === "win32") return "windows_appcontainer";
  if (process.platform === "darwin") return "macos_seatbelt";
  if (process.platform === "linux") return "linux_bwrap";
  return "docker";
}

async function tryNativeRunner(req: IsolationRunnerRequest): Promise<IsolationRunnerResult | null> {
  if (process.platform === "win32") {
    await ensureAppContainerHelperBuilt();
    return runInWindowsAppContainer(req);
  }
  if (process.platform === "darwin") {
    const status = await isMacosSeatbeltAvailable();
    if (status.available) return runInMacosSeatbelt(req);
  }
  if (process.platform === "linux") {
    const status = await isLinuxBwrapAvailable();
    if (status.available) return runInLinuxBwrap(req);
  }
  return null;
}

/**
 * Selects an isolated runner without EVER falling back to unrestricted host execution.
 */
export async function runIsolated(
  req: IsolationRunnerRequest,
  options?: {
    preferred?: IsolationBackend;
    allowSwitch?: boolean;
    dockerBin?: string;
    dockerImage?: string;
  },
): Promise<IsolationRunnerResult> {
  const preferred = options?.preferred ?? defaultNativeBackend();
  const allowSwitch = options?.allowSwitch ?? true;

  if (preferred === "docker") {
    const dockerStatus = await isDockerAvailable(options?.dockerBin);
    if (dockerStatus.available) {
      return runInDockerContainer(req, {
        dockerBin: options?.dockerBin,
        image: options?.dockerImage,
      });
    }
    if (!allowSwitch) {
      throw new Error(
        `Docker isolation unavailable (${dockerStatus.error}). Refusing unrestricted fallback.`,
      );
    }
    const nativeRes = await tryNativeRunner(req);
    if (nativeRes) {
      return {
        ...nativeRes,
        reason: `Switched from unavailable Docker to isolated ${nativeRes.backend} (never unrestricted).`,
      };
    }
    throw new Error("No isolated runner available. Refusing unrestricted fallback.");
  }

  if (preferred === "windows_appcontainer" && process.platform === "win32") {
    return runInWindowsAppContainer(req);
  }
  if (preferred === "macos_seatbelt" && process.platform === "darwin") {
    const status = await isMacosSeatbeltAvailable();
    if (status.available) return runInMacosSeatbelt(req);
  }
  if (preferred === "linux_bwrap" && process.platform === "linux") {
    const status = await isLinuxBwrapAvailable();
    if (status.available) return runInLinuxBwrap(req);
  }

  if (allowSwitch) {
    const dockerStatus = await isDockerAvailable(options?.dockerBin);
    if (dockerStatus.available) {
      return runInDockerContainer(req, {
        dockerBin: options?.dockerBin,
        image: options?.dockerImage,
      });
    }
  }
  throw new Error("No isolated runner available. Refusing unrestricted fallback.");
}

export {
  ensureAppContainerHelperBuilt,
  runInWindowsAppContainer,
} from "./windows-appcontainer.js";
export {
  isLinuxBwrapAvailable,
  isMacosSeatbeltAvailable,
  runInLinuxBwrap,
  runInMacosSeatbelt,
} from "./unix-sandbox.js";
export {
  DEFAULT_DOCKER_IMAGE,
  isDockerAvailable,
  runInDockerContainer,
} from "./docker-runner.js";
export {
  StaleApprovalError,
  UnseenRevisionError,
  applyApprovedProposal,
  buildProposalInIsolation,
  inventoryWorkspace,
  rejectProposal,
  resolveDependentSelection,
  type ProposalBuildResult,
  type ProposalEditUnit,
} from "./proposal-engine.js";
