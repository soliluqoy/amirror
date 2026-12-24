# Desktop Capability Matrix — Phase 1 Exit Evidence

- **Captured:** 2026-12-24 (`docs/evidence/phase1-verification.json`)
- **Host OS:** Microsoft Windows 10 Pro `10.0.19045` (Build 19045, x64)
- **Runtime:** Node.js `v24.22.3`, npm `11.19.1`, Git `2.56.1.windows.2`, Docker Server `29.8.2` (WSL2 Ubuntu), built-in `.NET Framework` `csc.exe` (`v4.0.30319`)
- **Desktop Host Installed:** `OpenAI.Codex` `26.1218.6710.0` (`OpenAI.Codex_2p2nqsd0c76g0`)
- **Machine Evidence File:** [phase1-verification.json](evidence/phase1-verification.json)

## Status Legend

- **VERIFIED (Automated)** — Proven end-to-end on this workstation with recorded evidence.
- **VERIFIED (Harness) / PENDING LIVE DESKTOP UI** — Protocol, manifests, local daemon, MCP stdio server, and React panel bundle verified against a real MCP client; live rendering/event delivery inside the running `OpenAI.Codex` GUI still requires interactive testing.
- **KNOWN LIMITATION** — Confirmed restriction from observed platform documentation or host behavior.

---

## Capability Matrix

| Area | Capability / Check | Status | Observed Evidence & Remaining Limitations |
|---|---|---|---|
| **Local Daemon** | Single-per-user Windows Named Pipe (`\\.\pipe\vcr-service-<user>`) + authenticated loopback dev bridge | **VERIFIED (Automated)** | Service listens on `\\.\pipe\vcr-*`, accepts concurrent clients, persists runtime logs, and authenticates bridge POSTs via random `X-VCR-Token`. |
| **MCP Server** | Stdio MCP adapter (`@modelcontextprotocol/sdk`) exposing tools + `ui://vcr/panel.html` (`text/html;profile=mcp-app`) | **VERIFIED (Automated)** | Real `StdioClientTransport` verified all 5 tools (`vcr_open_panel`, `vcr_status`, `vcr_record_hook`, `vcr_attach_selection`, `vcr_open_external_browser`) and 1.26 MB self-contained React HTML resource. |
| **Data Separation** | Panel-only `_meta` vs model-visible `content` separation | **VERIFIED (Harness) / PENDING LIVE DESKTOP UI** | Verified `vcr_open_panel` puts raw bridge token/service state only in `_meta.panelOnlyData` and omits it from `content[0].text`. Live `OpenAI.Codex` wire trace still required before claiming raw captures never leave the device. |
| **Conversation Panel** | React + TS panel mounted beside chat in `OpenAI.Codex` (`26.1218.6710.0`) | **PENDING LIVE DESKTOP UI** | Plugin manifests written in both `plugin/plugin.json` (`extensions.com.openai`) and `plugin/.codex-plugin/plugin.json` + `.mcp.json` matching bundled `OpenAI.Codex` plugins. Needs live load in `OpenAI.Codex`. |
| **Lifecycle Hooks** | `SessionStart`, `PreToolUse`, `PostToolUse`, `Stop` firing before panel opens | **VERIFIED (Harness) / PENDING LIVE DESKTOP UI** | `hook-cli.js` recorded 3 lifecycle events into local service before MCP panel opened and auto-discovered both a multi-app repo (`web-store` Vite + `admin-portal` Next.js) and a non-Git static HTML folder (`hasGit: false`). Needs live hook trust & trigger test inside `OpenAI.Codex`. |
| **Live Tab Access** | Observing actual interactive tab (scroll, modal state, element bounds) | **VERIFIED (Harness) / PENDING LIVE DESKTOP UI** | Dev-only bridge (`/vcr-bridge.js`) streamed scroll (`y: 420`) and modal open (`details-modal`) events with element bounds into local service. Note from bundled `OpenAI.Codex` `mcp-apps.md`: *"Screenshots of apps containing embedded frames and clicks inside transformed frames are unsupported."* |
| **Selection -> Chat** | Selecting an element in panel and attaching context to intended chat | **VERIFIED (Harness) / PENDING LIVE DESKTOP UI** | `vcr_attach_selection` recorded target selector, checkpoint pair, scope (`selected_instance`), and omitted excluded items (`excludedCount: 1`). Panel calls `ui/update-model-context` and `ui/message`; needs live composer verification in `OpenAI.Codex`. |
| **Blocked Iframe & Browser Handoff** | Detecting `X-Frame-Options: DENY` / `CSP frame-ancestors 'none'` and preserving panel state | **VERIFIED (Harness) / PENDING LIVE DESKTOP UI** | Fixture `/blocked` verified returning `X-Frame-Options: DENY` + `Content-Security-Policy: frame-ancestors 'none'`. `vcr_open_external_browser` persisted `beforeCheckpointId`, `afterCheckpointId`, `selectedChangeId`, and `pendingDecisions` across handoff, with direct-link fallback if `ui/open-link` does not auto-target built-in browser or carry auth session. |
| **Windows Native Isolation** | Win32 AppContainer (`VcrAppContainerRunner.exe` built via `csc.exe`) + Job Object (`KILL_ON_JOB_CLOSE`) | **VERIFIED (Automated)** | Canary pass in 3.2s: `canEditCopy=true`, `blockedOriginalWrite=true (EPERM)`, `blockedExternalSecretRead=true (EPERM)`, `blockedProdNetwork=true (ETIMEDOUT, 0 hits)`, clean teardown. **Implementation note:** Node 24 requires `--preserve-symlinks-main` inside AppContainer so `realpathSync` does not `lstat('C:\')`. Localhost preview loopback (`CheckNetIsolation`) will be verified in Phase 5. |
| **Docker Isolation** | `node:24-alpine`, non-root `1000:1000`, `--read-only`, `--cap-drop=ALL`, `--security-opt no-new-privileges`, `--network=none` | **VERIFIED (Automated)** | Canary pass in 6.1s on Docker `29.8.2`: `canEditCopy=true`, `blockedOriginalWrite=true (EROFS)`, `blockedExternalSecretRead=true (EACCES)`, `blockedProdNetwork=true (AbortError, 0 hits)`, clean teardown. Playwright Docker sandboxing will be verified in Phase 5/6. |
| **Fail-Closed Runner Policy** | Docker unavailable refuses unrestricted host fallback | **VERIFIED (Automated)** | `runIsolated(..., { preferred: "docker", allowSwitch: false })` threw `Refusing unrestricted fallback` with zero host execution. |

---

## How to Run the Live `OpenAI.Codex` Desktop Check

1. Build workspace (already compiled): `npm run build`
2. Load the local plugin folder `C:\zsolusi\diff-plugin\plugin` in `OpenAI.Codex` (Settings -> Plugins / Local plugin directory) and review/approve the lifecycle hooks in Settings -> Hooks.
3. Start the fixture app in a terminal: `npm start -w @vcr/fixture-checkout`
4. Open a new chat in `OpenAI.Codex` against a test workspace *without* opening the panel first, issue one edit prompt, and verify `vcr_status` reports recorded `SessionStart`/`PreToolUse` hooks.
5. Invoke `vcr_open_panel`, test selecting a control + **Attach Selection to Chat**, and click **Embed /blocked** to confirm live built-in browser handoff behavior.
