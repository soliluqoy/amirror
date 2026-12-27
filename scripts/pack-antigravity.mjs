#!/usr/bin/env node
// Package AMirror into a portable, self-contained Antigravity plugin bundle (and optional .zip).
// Usage:
//   node scripts/pack-antigravity.mjs [--out <dir>] [--zip <file.zip>] [--provider agy|codex|auto] [--no-hooks]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const RUNTIME_SCRIPTS = [
  "amirror-cli.mjs",
  "live-ask.mjs",
  "live-frame.html",
  "live-proxy.mjs",
  "live-ui.html",
  "porcelain.css",
  "postai-preview.mjs",
  "pr-card.mjs",
  "shadow-preview.mjs",
  "source-edits.mjs",
  "viewer.mjs",
];

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" fill="none">
  <rect x="14" y="14" width="100" height="100" rx="22" fill="#12171D" stroke="#6CE8CE" stroke-width="5.5"/>
  <path d="M64 20V108" stroke="#6CE8CE" stroke-width="4.5" stroke-dasharray="6 5" stroke-linecap="round"/>
  <path d="M31 92L54 36H58V92H49V76H37.5L31 92ZM41 67H49V48L41 67Z" fill="#9EB0BF"/>
  <path d="M97 92L74 36H70V92H79V76H90.5L97 92ZM87 67H79V48L87 67Z" fill="#6CE8CE"/>
</svg>
`;

function getFlag(args, name, fallback = undefined) {
  const prefix = name + "=";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === name) {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) return fallback;
      return next;
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length) || fallback;
    }
  }
  return fallback;
}

function copyFileEnsured(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

function createZip(sourceDir, zipPath) {
  const absZip = path.resolve(zipPath);
  fs.mkdirSync(path.dirname(absZip), { recursive: true });
  if (fs.existsSync(absZip)) fs.rmSync(absZip, { force: true });

  if (process.platform === "win32") {
    // tar -a -cf produces standard forward-slash zip entries on Windows 10/11
    execFileSync("tar", ["-a", "-cf", absZip, "-C", sourceDir, "."], { stdio: "inherit" });
  } else {
    execFileSync("zip", ["-rq", absZip, "."], { cwd: sourceDir, stdio: "inherit" });
  }
  return absZip;
}

function main() {
  const args = process.argv.slice(2);
  const outDir = path.resolve(getFlag(args, "--out", path.join(ROOT, ".vcr-tmp", "amirror-antigravity")));
  const zipPath = getFlag(args, "--zip", undefined);
  const provider = getFlag(args, "--provider", "agy");
  const noHooks = args.includes("--no-hooks");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const version = pkg.version || "0.6.0";

  // Ensure packages are built
  const requiredDist = [
    "packages/mcp-adapter/dist/server.js",
    "packages/mcp-adapter/dist/hook-cli.js",
    "packages/service/dist/cli.js",
    "packages/panel-ui/dist/panel.html",
  ];
  for (const rel of requiredDist) {
    if (!fs.existsSync(path.join(ROOT, rel))) {
      throw new Error(`Missing build artifact: ${rel}. Run \`npm run build\` first.`);
    }
  }

  // Clean output directory
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Antigravity plugin manifest (strictly valid top-level fields)
  const pluginJson = {
    name: "amirror",
    displayName: "AMirror",
    version,
    description:
      "Live split-screen full-stack sandbox, visual and code diff review, closed-loop UI verification, PR evidence cards, and 1-click Undo.",
    author: {
      name: "AMirror",
      url: "https://github.com/soliluqoy/amirror",
    },
    homepage: "https://github.com/soliluqoy/amirror",
    repository: "https://github.com/soliluqoy/amirror",
    logo: "assets/logo.svg",
    suggestedPrompts: [
      "Open AMirror for this project and watch live changes",
      "Launch the AMirror live split workbench for my local dev server",
      "Run AMirror UI verification across desktop and mobile",
    ],
  };
  writeJson(path.join(outDir, "plugin.json"), pluginJson);

  // 2. Portable MCP config using ${PLUGIN_ROOT}
  const mcpConfig = {
    mcpServers: {
      amirror: {
        command: "node",
        args: ["${PLUGIN_ROOT}/runtime/packages/mcp-adapter/dist/server.js"],
        env: {
          VCR_PROVIDER: provider,
          VCR_HOST: "antigravity",
        },
      },
    },
  };
  writeJson(path.join(outDir, "mcp_config.json"), mcpConfig);

  // 3. Lifecycle hooks (relative to plugin folder for full Antigravity compatibility, or omitted with --no-hooks)
  if (!noHooks) {
    const hookCmd = "node ./runtime/packages/mcp-adapter/dist/hook-cli.js --host antigravity";
    const toolMatcher =
      "edit_file|write_file|run_command|replace_file_content|multi_replace_file_content|write_to_file|notebook_edit";
    const hooksConfig = {
      amirror: {
        SessionStart: [{ type: "command", command: `${hookCmd} SessionStart`, timeout: 5 }],
        PreToolUse: [
          {
            matcher: toolMatcher,
            hooks: [{ type: "command", command: `${hookCmd} PreToolUse`, timeout: 5 }],
          },
        ],
        PostToolUse: [
          {
            matcher: toolMatcher,
            hooks: [{ type: "command", command: `${hookCmd} PostToolUse`, timeout: 5 }],
          },
        ],
        Stop: [{ type: "command", command: `${hookCmd} Stop`, timeout: 5 }],
      },
    };
    writeJson(path.join(outDir, "hooks.json"), hooksConfig);
  }

  // 4. Logo, skill, and user-facing README
  fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(outDir, "assets", "logo.svg"), LOGO_SVG, "utf8");

  copyFileEnsured(
    path.join(ROOT, "plugin", "skills", "amirror", "SKILL.md"),
    path.join(outDir, "skills", "amirror", "SKILL.md"),
  );

  const readme = `# AMirror (Antigravity Plugin v${version})

Native Antigravity plugin for **AMirror** — live split-screen full-stack sandbox, visual & code diff review, closed-loop UI verification, PR evidence cards, and 1-click Undo.

- Source & docs: https://github.com/soliluqoy/amirror
- Tools: \`vcr_open_panel\`, \`vcr_open_live_viewer\`, \`vcr_capture\`, \`vcr_compare\`, \`vcr_restore_checkpoint\`, \`vcr_verify_ui\`, \`vcr_export_pr_card\`, \`vcr_status\`, \`vcr_timeline\`, \`vcr_pause\`
`;
  fs.writeFileSync(path.join(outDir, "README.md"), readme, "utf8");

  // 5. Stage runtime/ (prebuilt dist + scripts + workspace package manifests for `npm ci --omit=dev`)
  const runtimeDir = path.join(outDir, "runtime");
  for (const rel of ["package.json", "package-lock.json", "fixtures/checkout-app/package.json"]) {
    copyFileEnsured(path.join(ROOT, rel), path.join(runtimeDir, rel));
  }

  const packagesRoot = path.join(ROOT, "packages");
  for (const entry of fs.readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesRoot, entry.name);
    copyFileEnsured(path.join(pkgDir, "package.json"), path.join(runtimeDir, "packages", entry.name, "package.json"));

    const distDir = path.join(pkgDir, "dist");
    if (fs.existsSync(distDir)) {
      for (const f of fs.readdirSync(distDir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        if (!/\.(js|html)$/.test(f.name) || /\.test\.js$/.test(f.name)) continue;
        copyFileEnsured(
          path.join(distDir, f.name),
          path.join(runtimeDir, "packages", entry.name, "dist", f.name),
        );
      }
    }
  }

  const csSource = path.join(ROOT, "packages", "isolation", "native", "VcrAppContainerRunner.cs");
  if (fs.existsSync(csSource)) {
    copyFileEnsured(csSource, path.join(runtimeDir, "packages", "isolation", "native", "VcrAppContainerRunner.cs"));
  }

  for (const scriptFile of RUNTIME_SCRIPTS) {
    const src = path.join(ROOT, "scripts", scriptFile);
    if (fs.existsSync(src)) {
      copyFileEnsured(src, path.join(runtimeDir, "scripts", scriptFile));
    }
  }

  console.log(`Staged Antigravity plugin bundle: ${outDir}`);
  if (zipPath) {
    const absZip = createZip(outDir, zipPath);
    const sizeKb = Math.round(fs.statSync(absZip).size / 1024);
    console.log(`Created zip archive: ${absZip} (${sizeKb} KB)`);
  }
}

main();
