# AMirror

**AMirror** is a live split-screen full-stack sandbox and visual diff plugin for **Antigravity** and **Codex Desktop**.

Watch local web apps as you edit, compare visual and line-level code diffs with 1-click **Undo / Redo**, or pop out the zero-touch **Live Split Workbench** to propose UI and backend edits, test them live in an isolated shadow sandbox with an in-memory database and live API inspector, and accept or discard before anything touches your workspace.

---

## Key Features

- **Antigravity Side Pane & Sidebar MCP App (`AMirror`):**
  - Clean **Before / After** comparison (`Split` draggable 50/50 divider, `Side by side`, `After`, and pixel `Diff`).
  - Automatic file-watching & lifecycle hook captures (`Watching` / `Paused`).
  - Lightweight content-addressed source snapshots on every capture with inline **Code diff** and real 1-click **Undo / Redo** (backed by a per-workspace undo/redo stack).
  - Click any element on the preview to attach it to chat in one click.
  - Optional **History** drawer for browsing or restoring older snapshots, and 1-click **Recent projects** switching.
- **Full-Window Live Split Workbench (`vcr_open_live_viewer`):**
  - **Zero-touch loopback proxy with WebSocket/HMR passthrough** ([scripts/live-proxy.mjs](scripts/live-proxy.mjs)) — injects the live bridge in memory with live HMR and zero helper files added to target repos.
  - **Exact React/Vue/Svelte Component-to-Source Mapping** ([scripts/live-frame.html](scripts/live-frame.html)) — clicking any element resolves component stack and exact `file:line` coordinates directly into proposal prompts.
  - **Left pane (Original):** Browsable local site, completely untouched until you click Accept.
  - **Right pane (Universal Full-Stack Shadow Sandbox)** ([scripts/shadow-preview.mjs](scripts/shadow-preview.mjs)): Works across Vite, Next.js, Cloudflare Workers, Node servers, Static HTML, and PostAI — runs modified frontend + backend in a disposable shadow server with ephemeral `:memory:` DB and a live **API & Error Inspector** (`API: N`).
  - **Direct Accept / Discard / 1-click Undo:** Atomic multi-file writes with stale-file conflict checks and byte-identical Undo.
- **Closed-Loop Agent UI Verification (`vcr_verify_ui`) & Hosted Visual PR Evidence Cards (`vcr_export_pr_card`):**
  - Automated multi-viewport (`desktop` + `mobile`) audit for console errors, failed network requests, horizontal overflow, broken images, accessibility gaps, and baseline layout shifts.
  - 1-click export of a self-contained interactive Before/After HTML slider and GitHub Pull Request Markdown summary — with optional live Cloudflare Workers + R2 publishing (`--publish` / `publish: true`) via [cloud/pr-worker](cloud/pr-worker/src/index.ts).
- **Portable CLI (`amirror`) & Cross-Platform Isolation:**
  - `node scripts/amirror-cli.mjs init --host antigravity|claude|codex|cursor` configures any supported host without hardcoded paths (plus `--no-hooks` for public directory compliance).
  - Fail-closed native isolation across **Windows AppContainer**, **macOS Seatbelt**, **Linux Bubblewrap**, and **Docker**.

---

## Quick Start

### Requirements
- Node.js 24+
- Playwright Chromium (`npx playwright install chromium` if not already installed)
- Antigravity (`agy`) and/or Codex (`codex`) CLI for live workbench edit proposals

### Build & Test

```powershell
npm install
npm run build
npm test
```

### Install in Antigravity

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-antigravity.ps1
```

This builds all packages and installs the native Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, `hooks.json`, `skills/amirror/SKILL.md`, and `assets/logo.svg`) to `%USERPROFILE%\.gemini\config\plugins\amirror`. Pass `-Snapshot` to install a self-contained runtime snapshot under `%LOCALAPPDATA%\AMirrorAntigravity`.

### Install in Codex Desktop

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-desktop.ps1
```

---

## Verification Scripts

| Script | What it verifies |
| --- | --- |
| `npm test` | Store (CAS + SQLite), Playwright recorder, diff-engine, and Windows AppContainer/Docker isolation unit tests |
| `npm run verify:upgrades` | WebSocket HMR proxy tunnel, universal full-stack shadow preview, `vcr_verify_ui` self-check, Visual PR Evidence Card export, and `amirror` CLI |
| `node scripts/verify-live-proxy.mjs` | Zero-touch loopback reverse proxy (`/__vcr_live.html`, Origin/Referer rewrite, multi `Set-Cookie`, redirects, 502 handling) |
| `node scripts/verify-viewer.mjs <workspace>` | External history viewer, 50/50 split divider, viewports, launch expiry, and origin/auth checks |
| `node scripts/verify-postai-preview.mjs <postai-dir>` | Sandboxed interactive preview, isolated in-memory API, and DB reset |
| `node scripts/verify-fullstack.mjs <postai-dir>` | Full-stack shadow `server.js` + `src.jsx` preview, live API telemetry, crash isolation, and atomic multi-file apply/undo |
| `node scripts/verify-source.mjs <postai-dir> --provider agy` | End-to-end live workbench with real AI proposals, isolated testing, reject, accept, reload, and byte-identical undo |

---

## Architecture & Planning Docs

- [Product brief](PRODUCT-BRIEF.md)
- [Engineering blueprint](ENGINEERING-BLUEPRINT.md)
- [Implementation directives](IMPLEMENTATION.md)
- [Setup and limits](docs/setup-and-limits.md)
- [Capability matrix](docs/capability-matrix.md)
