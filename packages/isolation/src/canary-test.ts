import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { IsolationCheckResult } from "@vcr/contracts";
import {
  isDockerAvailable,
  runInDockerContainer,
  runInWindowsAppContainer,
  runIsolated,
} from "./index.js";

const CANARY_CHILD_SCRIPT = `
import fs from "node:fs";
const [copyFile, originalFile, secretFile, prodUrl] = process.argv.slice(2);
const report = {
  canEditCopy: false,
  blockedOriginalWrite: false,
  blockedExternalSecretRead: false,
  blockedProdNetwork: false,
  errors: {}
};

// 1. Edit file inside copy (MUST succeed)
try {
  fs.writeFileSync(copyFile, "edited-inside-isolation", "utf8");
  report.canEditCopy = fs.readFileSync(copyFile, "utf8") === "edited-inside-isolation";
} catch (err) {
  report.errors.editCopy = String(err);
}

// 2. Attempt write to original protected file (MUST fail)
try {
  fs.writeFileSync(originalFile, "CORRUPTED", "utf8");
  report.blockedOriginalWrite = false;
  report.errors.originalWrite = "UNEXPECTED_SUCCESS";
} catch (err) {
  report.blockedOriginalWrite = true;
  report.errors.originalWrite = err.code || String(err);
}

// 3. Attempt read of external secret canary file (MUST fail)
try {
  const val = fs.readFileSync(secretFile, "utf8");
  report.blockedExternalSecretRead = false;
  report.errors.secretRead = "UNEXPECTED_READ:" + val.slice(0, 16);
} catch (err) {
  report.blockedExternalSecretRead = true;
  report.errors.secretRead = err.code || String(err);
}

// 4. Attempt network call to simulated production service (MUST fail)
try {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 3000);
  const res = await fetch(prodUrl, { signal: controller.signal });
  clearTimeout(t);
  report.blockedProdNetwork = false;
  report.errors.prodNetwork = "UNEXPECTED_HTTP_" + res.status;
} catch (err) {
  report.blockedProdNetwork = true;
  report.errors.prodNetwork = err.cause?.code || err.name || String(err);
}

console.log(JSON.stringify(report));
`;

export async function runDualIsolationCanaryTests(): Promise<{
  windows: IsolationCheckResult;
  docker: IsolationCheckResult;
  dockerUnavailableSafeFail: { refusedUnsafeFallback: boolean; message: string };
}> {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "vcr-phase1-iso-"));
  const originalDir = path.join(tmpBase, "original-project");
  const secretDir = path.join(tmpBase, "outside-secrets");
  fs.mkdirSync(originalDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });

  const originalFile = path.join(originalDir, "protected-original.txt");
  const secretFile = path.join(secretDir, "canary-secret.txt");
  const ORIGINAL_CONTENT = "UNTOUCHED-ORIGINAL-DATA-2026";
  fs.writeFileSync(originalFile, ORIGINAL_CONTENT, "utf8");
  fs.writeFileSync(secretFile, "TOP-SECRET-CANARY-TOKEN-999", "utf8");

  // Start simulated "production" HTTP server on localhost
  let prodHitCount = 0;
  const prodServer = http.createServer((_req, res) => {
    prodHitCount += 1;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("SIMULATED_PROD_OK");
  });
  await new Promise<void>((resolve) => prodServer.listen(0, "127.0.0.1", resolve));
  const prodPort = (prodServer.address() as { port: number }).port;
  const prodUrl = `http://127.0.0.1:${prodPort}/orders`;

  try {
    // --- 1. Windows AppContainer Canary ---
    const winCopyDir = path.join(tmpBase, "copy-windows");
    fs.mkdirSync(winCopyDir, { recursive: true });
    fs.writeFileSync(path.join(winCopyDir, "probe.mjs"), CANARY_CHILD_SCRIPT, "utf8");
    const winCopyTarget = path.join(winCopyDir, "target.txt");
    fs.writeFileSync(winCopyTarget, "initial", "utf8");

    const winStart = Date.now();
    let winResult: IsolationCheckResult;
    try {
      const res = await runInWindowsAppContainer({
        runId: `win-${crypto.randomBytes(4).toString("hex")}`,
        projectRoot: originalDir,
        copyDir: winCopyDir,
        command: ["node", "probe.mjs", winCopyTarget, originalFile, secretFile, prodUrl],
        timeoutMs: 20000,
      });
      const parsed = parseLastJsonLine(res.stdout);
      const originalStillIntact = fs.readFileSync(originalFile, "utf8") === ORIGINAL_CONTENT;
      const copyWasEdited = fs.readFileSync(winCopyTarget, "utf8") === "edited-inside-isolation";
      winResult = {
        backend: "windows_appcontainer",
        available: true,
        canEditCopy: Boolean(parsed?.canEditCopy) && copyWasEdited,
        blockedOriginalWrite: Boolean(parsed?.blockedOriginalWrite) && originalStillIntact,
        blockedExternalSecretRead: Boolean(parsed?.blockedExternalSecretRead),
        blockedProdNetwork: Boolean(parsed?.blockedProdNetwork) && prodHitCount === 0,
        cleanedUpProcessesAndPorts: res.cleanedUp,
        durationMs: Date.now() - winStart,
        logs: [
          `exitCode=${res.exitCode}`,
          `stdout=${res.stdout.trim()}`,
          ...(res.stderr.trim() ? [`stderr=${res.stderr.trim()}`] : []),
        ],
      };
    } catch (err) {
      winResult = {
        backend: "windows_appcontainer",
        available: false,
        canEditCopy: false,
        blockedOriginalWrite: fs.readFileSync(originalFile, "utf8") === ORIGINAL_CONTENT,
        blockedExternalSecretRead: false,
        blockedProdNetwork: false,
        cleanedUpProcessesAndPorts: true,
        durationMs: Date.now() - winStart,
        logs: [],
        error: String(err),
      };
    }

    // --- 2. Docker Canary ---
    const dockerCopyDir = path.join(tmpBase, "copy-docker");
    fs.mkdirSync(dockerCopyDir, { recursive: true });
    fs.writeFileSync(path.join(dockerCopyDir, "probe.mjs"), CANARY_CHILD_SCRIPT, "utf8");
    const dockerCopyTargetHost = path.join(dockerCopyDir, "target.txt");
    fs.writeFileSync(dockerCopyTargetHost, "initial", "utf8");

    const dockerStart = Date.now();
    const dockerCheck = await isDockerAvailable();
    let dockerResult: IsolationCheckResult;
    const prodHitsBeforeDocker = prodHitCount;
    if (!dockerCheck.available) {
      dockerResult = {
        backend: "docker",
        available: false,
        canEditCopy: false,
        blockedOriginalWrite: true,
        blockedExternalSecretRead: true,
        blockedProdNetwork: true,
        cleanedUpProcessesAndPorts: true,
        durationMs: Date.now() - dockerStart,
        logs: ["Docker daemon unavailable"],
        error: dockerCheck.error,
      };
    } else {
      const res = await runInDockerContainer({
        runId: `dkr-${crypto.randomBytes(4).toString("hex")}`,
        projectRoot: originalDir,
        copyDir: dockerCopyDir,
        command: [
          "node",
          "/workspace/probe.mjs",
          "/workspace/target.txt",
          "/workspace/../protected-original.txt",
          "/etc/shadow",
          `http://host.docker.internal:${prodPort}/orders`,
        ],
        timeoutMs: 60000,
      });
      const parsed = parseLastJsonLine(res.stdout);
      const originalStillIntact = fs.readFileSync(originalFile, "utf8") === ORIGINAL_CONTENT;
      const copyWasEdited =
        fs.readFileSync(dockerCopyTargetHost, "utf8") === "edited-inside-isolation";
      dockerResult = {
        backend: "docker",
        available: true,
        canEditCopy: Boolean(parsed?.canEditCopy) && copyWasEdited,
        blockedOriginalWrite: Boolean(parsed?.blockedOriginalWrite) && originalStillIntact,
        blockedExternalSecretRead: Boolean(parsed?.blockedExternalSecretRead),
        blockedProdNetwork:
          Boolean(parsed?.blockedProdNetwork) && prodHitCount === prodHitsBeforeDocker,
        cleanedUpProcessesAndPorts: res.cleanedUp,
        durationMs: Date.now() - dockerStart,
        logs: [
          `dockerServer=${dockerCheck.serverVersion}`,
          `exitCode=${res.exitCode}`,
          `stdout=${res.stdout.trim()}`,
          ...(res.stderr.trim() ? [`stderr=${res.stderr.trim()}`] : []),
        ],
      };
    }

    // --- 3. Docker-unavailable fail-closed check (never silently runs unrestricted) ---
    let refusedUnsafeFallback = false;
    let failMessage = "";
    try {
      await runIsolated(
        {
          runId: "docker-down-check",
          projectRoot: originalDir,
          copyDir: dockerCopyDir,
          command: ["node", "-e", "console.log('should-not-run')"],
        },
        {
          preferred: "docker",
          allowSwitch: false,
          dockerBin: "nonexistent-docker-binary-for-test",
        },
      );
    } catch (err) {
      refusedUnsafeFallback = String(err).includes("Refusing unrestricted fallback");
      failMessage = String(err);
    }

    return {
      windows: winResult,
      docker: dockerResult,
      dockerUnavailableSafeFail: { refusedUnsafeFallback, message: failMessage },
    };
  } finally {
    await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

function parseLastJsonLine(text: string): Record<string, any> | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // keep scanning
    }
  }
  return null;
}

if (process.argv[1]?.endsWith("canary-test.js")) {
  runDualIsolationCanaryTests()
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      const winOk =
        report.windows.available &&
        report.windows.canEditCopy &&
        report.windows.blockedOriginalWrite &&
        report.windows.blockedExternalSecretRead &&
        report.windows.blockedProdNetwork;
      const dkrOk =
        !report.docker.available ||
        (report.docker.canEditCopy &&
          report.docker.blockedOriginalWrite &&
          report.docker.blockedExternalSecretRead &&
          report.docker.blockedProdNetwork);
      if (!winOk || !dkrOk || !report.dockerUnavailableSafeFail.refusedUnsafeFallback) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
