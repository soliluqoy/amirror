import type {
  IsolationBackend,
  IsolationRunnerRequest,
  IsolationRunnerResult,
} from "@vcr/contracts";
import { isDockerAvailable, runInDockerContainer } from "./docker-runner.js";
import { ensureAppContainerHelperBuilt, runInWindowsAppContainer } from "./windows-appcontainer.js";

export interface RunnerSelection {
  backend: IsolationBackend;
  reason: string;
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
  const preferred = options?.preferred ?? "windows_appcontainer";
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
    // Only switch to Windows AppContainer if available on Windows
    if (process.platform === "win32") {
      await ensureAppContainerHelperBuilt();
      const res = await runInWindowsAppContainer(req);
      return {
        ...res,
        reason: `Switched from unavailable Docker to isolated Windows AppContainer (never unrestricted).`,
      };
    }
    throw new Error("No isolated runner available. Refusing unrestricted fallback.");
  }

  // Preferred: windows_appcontainer
  if (process.platform === "win32") {
    return runInWindowsAppContainer(req);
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
