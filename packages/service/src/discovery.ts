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
    startCommand,
    detectionSource,
    active: true,
  };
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
