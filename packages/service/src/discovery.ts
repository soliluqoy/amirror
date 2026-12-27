import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppRecord, ProjectRecord } from "@vcr/contracts";

/**
 * Read-only workspace and web app discovery.
 * Never executes arbitrary project scripts.
 */
export function discoverWorkspace(workspacePath: string): {
  project: ProjectRecord;
  apps: AppRecord[];
} {
  const absRoot = path.resolve(workspacePath);
  const now = new Date().toISOString();
  const hasGit = fs.existsSync(path.join(absRoot, ".git"));
  const projectId = stableProjectId(absRoot, hasGit);
  const displayName = path.basename(absRoot) || absRoot;

  const project: ProjectRecord = {
    projectId,
    displayName,
    workspacePaths: [absRoot],
    hasGit,
    createdAt: now,
    updatedAt: now,
  };

  const apps: AppRecord[] = [];
  const candidateDirs = new Set<string>([absRoot]);

  const rootPkg = readJsonSafe(path.join(absRoot, "package.json"));
  if (rootPkg && Array.isArray(rootPkg.workspaces)) {
    for (const pattern of rootPkg.workspaces) {
      if (typeof pattern !== "string") continue;
      for (const dir of expandSimpleWorkspacePattern(absRoot, pattern)) {
        candidateDirs.add(dir);
      }
    }
  }

  for (const sub of ["apps", "packages", "web", "client", "frontend", "fixtures"]) {
    const subPath = path.join(absRoot, sub);
    if (isDir(subPath)) {
      for (const entry of fs.readdirSync(subPath, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          candidateDirs.add(path.join(subPath, entry.name));
        }
      }
    }
  }

  for (const dir of candidateDirs) {
    const detected = detectAppInDir(dir, projectId);
    if (detected) {
      apps.push(detected);
    }
  }

  return { project, apps };
}

function stableProjectId(absRoot: string, hasGit: boolean): string {
  // Stable hash derived from git remote/root when available, else canonical path
  let seed = absRoot.toLowerCase();
  if (hasGit) {
    const gitConfigPath = path.join(absRoot, ".git", "config");
    if (fs.existsSync(gitConfigPath)) {
      const text = fs.readFileSync(gitConfigPath, "utf8");
      const remoteMatch = text.match(/url\s*=\s*(.+)/);
      if (remoteMatch?.[1]) {
        seed = `git:${remoteMatch[1].trim().toLowerCase()}`;
      }
    }
  }
  return "proj_" + crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

function detectAppInDir(dir: string, projectId: string): AppRecord | null {
  const pkg = readJsonSafe(path.join(dir, "package.json"));
  const deps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  } as Record<string, string>;

  let framework: string | null = null;
  let detectionSource: AppRecord["detectionSource"] = "manifest";

  if (deps["next"]) framework = "nextjs";
  else if (deps["vite"]) framework = "vite";
  else if (deps["astro"]) framework = "astro";
  else if (deps["nuxt"]) framework = "nuxt";
  else if (deps["@sveltejs/kit"]) framework = "sveltekit";
  else if (deps["react"] || deps["vue"] || deps["svelte"]) framework = "spa";
  else if (pkg?.scripts?.dev || pkg?.scripts?.start) {
    // Check if it looks like a web server or has HTML
    if (
      fs.existsSync(path.join(dir, "index.html")) ||
      fs.existsSync(path.join(dir, "public", "index.html")) ||
      fs.existsSync(path.join(dir, "server.js")) ||
      fs.existsSync(path.join(dir, "server.mjs")) ||
      fs.existsSync(path.join(dir, "src", "server.mjs")) ||
      fs.existsSync(path.join(dir, "src", "server.js"))
    ) {
      framework = "node-web";
    }
  }

  if (!framework && fs.existsSync(path.join(dir, "index.html"))) {
    framework = "static-html";
    detectionSource = "html";
  }

  if (!framework) return null;

  const appId =
    "app_" +
    crypto
      .createHash("sha256")
      .update(`${projectId}:${path.resolve(dir).toLowerCase()}`)
      .digest("hex")
      .slice(0, 12);

  const startCommand =
    typeof pkg?.scripts?.dev === "string"
      ? "npm run dev"
      : typeof pkg?.scripts?.start === "string"
        ? "npm run start"
        : undefined;

  return {
    appId,
    projectId,
    name: (typeof pkg?.name === "string" ? pkg.name : path.basename(dir)) || "web-app",
    rootDir: path.resolve(dir),
    framework,
    devUrl: inferDevUrlFromDir(dir, pkg, framework),
    startCommand,
    detectionSource,
    active: true,
  };
}

function inferPortFromText(text: string): number | undefined {
  const patterns = [
    /--port(?:=|\s+)(\d{2,5})/i,
    /(?:^|\s)-p\s+(\d{2,5})\b/i,
    /\bPORT\s*=\s*(\d{2,5})\b/i,
    /\bport\s*:\s*(\d{2,5})\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) {
      const p = Number(m[1]);
      if (p >= 80 && p <= 65535) return p;
    }
  }
  return undefined;
}

function inferDevUrlFromDir(dir: string, pkg: Record<string, any> | null, framework: string): string | undefined {
  const scriptBlob = `${pkg?.scripts?.dev || ""} ${pkg?.scripts?.start || ""}`;
  let port = inferPortFromText(scriptBlob);
  if (!port) {
    for (const cfg of ["vite.config.ts", "vite.config.js", "vite.config.mjs", "wrangler.jsonc", "wrangler.toml"]) {
      const full = path.join(dir, cfg);
      if (fs.existsSync(full)) {
        try {
          port = inferPortFromText(fs.readFileSync(full, "utf8").slice(0, 8000));
          if (port) break;
        } catch {
          // ignore unreadable config
        }
      }
    }
  }
  if (!port) {
    if (framework === "vite") port = 5173;
    else if (framework === "nextjs" || framework === "nuxt") port = 3000;
    else if (framework === "astro") port = 4321;
    else if (framework === "sveltekit") port = 5173;
  }
  return port ? `http://127.0.0.1:${port}/` : undefined;
}

async function probeCandidateUrl(
  candidate: string,
  timeoutMs = 280,
  externalSignal?: AbortSignal,
): Promise<string | null> {
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
    ) {
      return null;
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([timeoutSignal, externalSignal])
      : timeoutSignal;
    const res = await fetch(parsed.href, {
      method: "GET",
      redirect: "manual",
      signal,
    });
    if (res.body) await res.body.cancel().catch(() => {});
    if (res.status > 0 && res.status < 500) {
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      // Skip JSON-only internal API endpoints or non-web servers when probing generic ports
      if (ct.includes("text/html") || res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308 || ct === "") {
        return `${parsed.origin}/`;
      }
    }
  } catch {
    // port closed, aborted, or timed out
  }
  return null;
}

/**
 * Probes candidates concurrently and returns the highest-priority live URL as soon as
 * all higher-priority candidates have either succeeded or settled, aborting remaining probes.
 */
async function probeOrderedBatch(candidates: string[], timeoutMs = 280): Promise<string | undefined> {
  if (candidates.length === 0) return undefined;
  const controller = new AbortController();
  const settled: Array<string | null | undefined> = new Array(candidates.length).fill(undefined);

  return new Promise<string | undefined>((resolve) => {
    let done = false;
    let remaining = candidates.length;

    const tryResolve = () => {
      if (done) return;
      for (let i = 0; i < candidates.length; i++) {
        if (settled[i] === undefined) return; // higher-priority candidate still pending
        if (typeof settled[i] === "string") {
          done = true;
          controller.abort();
          resolve(settled[i] as string);
          return;
        }
      }
      if (remaining === 0) {
        done = true;
        resolve(undefined);
      }
    };

    candidates.forEach((candidate, idx) => {
      void probeCandidateUrl(candidate, timeoutMs, controller.signal).then((res) => {
        settled[idx] = res;
        remaining -= 1;
        tryResolve();
      });
    });
  });
}

/**
 * Probes project-hinted URLs first and short-circuits immediately once a live dev server
 * responds, falling back to common loopback dev ports only if needed.
 */
export async function probeLiveDevUrl(
  workspacePath: string,
  preferredUrls: string[] = [],
  excludePorts: number[] = [],
): Promise<string | undefined> {
  const excluded = new Set(excludePorts.filter((p) => Number.isInteger(p) && p > 0));
  const { apps } = discoverWorkspace(workspacePath);
  const priorityCandidates: string[] = [];
  const fallbackCandidates: string[] = [];
  const seen = new Set<string>();

  const pushTo = (list: string[], raw?: string) => {
    if (!raw) return;
    try {
      const u = new URL(raw);
      if (
        (u.protocol !== "http:" && u.protocol !== "https:") ||
        !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
      ) {
        return;
      }
      const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
      if (excluded.has(port)) return;
      const normalized = `${u.origin}/`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        list.push(normalized);
      }
    } catch {
      // ignore invalid candidate
    }
  };

  for (const u of preferredUrls) pushTo(priorityCandidates, u);
  for (const app of apps) pushTo(priorityCandidates, app.devUrl);
  for (const port of [5173, 3000, 4321, 8787, 8080, 4173, 5174, 3001, 3002, 5175]) {
    if (excluded.has(port)) continue;
    pushTo(fallbackCandidates, `http://127.0.0.1:${port}/`);
  }

  const priorityHit = await probeOrderedBatch(priorityCandidates, 240);
  if (priorityHit) return priorityHit;
  return probeOrderedBatch(fallbackCandidates, 240);
}

function expandSimpleWorkspacePattern(root: string, pattern: string): string[] {
  const clean = pattern.replace(/\\/g, "/").replace(/\/+$/, "");
  if (clean.endsWith("/*")) {
    const base = path.join(root, clean.slice(0, -2));
    if (!isDir(base)) return [];
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(base, e.name));
  }
  const direct = path.join(root, clean);
  return isDir(direct) ? [direct] : [];
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJsonSafe(filePath: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}
