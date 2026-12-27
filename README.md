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
- **Node.js 24+**
- **Antigravity** (and/or Codex Desktop)

### One-Line Install for Antigravity (Recommended)

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/soliluqoy/amirror/main/install.ps1 | iex
```

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/soliluqoy/amirror/main/install.sh | bash
```

This downloads the latest prebuilt Antigravity plugin bundle from GitHub Releases (or builds from `main` if no release is published yet), installs runtime dependencies and Playwright Chromium, and registers the self-contained plugin at `~/.gemini/config/plugins/amirror` using portable `${PLUGIN_ROOT}` paths.

Optional environment flags:
- `AMIRROR_VERSION=v0.6.0` (or `main`) — pin a release tag or build from a branch
- `AMIRROR_NO_HOOKS=1` — install without lifecycle hooks
- `AMIRROR_SKIP_BROWSER=1` — skip `playwright install chromium`

### Local Development Install (From a Cloned Repo)

```powershell
npm install
npm run build
npm test
powershell -ExecutionPolicy Bypass -File scripts\install-antigravity.ps1
```

To package and validate the standalone Antigravity release zip locally:

```powershell
npm run pack:antigravity
agy plugin validate .vcr-tmp/amirror-antigravity.zip --strict
```

Pushing a version tag (e.g. `git tag v0.6.0 && git push --tags`) triggers [`.github/workflows/release.yml`](.github/workflows/release.yml) to build and publish `amirror-antigravity.zip` to GitHub Releases automatically.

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
