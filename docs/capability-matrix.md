# Desktop verification for Visual Change Review 0.2.0

Tested on Windows 10 build 19045 with ChatGPT (OpenAI.Codex 26.1218.6710.0), Codex CLI 0.180.0, Node 24.22.3 and Docker Desktop engine 29.8.2. The desktop profile and a Chromium test host were checked independently.

| Area | Result | Evidence and limits |
| --- | --- | --- |
| Install | Passed | The [profile check](evidence/desktop-profile.json) found the enabled local plugin, skill, nine MCP tools, and panel HTML. An ephemeral thread used the installed server to discover two apps and compare real mobile captures in a temporary store. |
| Hook delivery | Passed in the app server | All four commands were enabled and trusted. An ephemeral test session using a local response fixture delivered SessionStart, PreToolUse, PostToolUse and Stop. The history contained one manual and two automatic captures. The test used a harmless shell command and changed the fixture page independently. |
| Review panel | Passed in Chromium | The installed HTML loaded in an iframe with a test MCP host. Capture, monitor, manual refresh, visual changes, pixel view, selection context, browser handoff, pause and restart were exercised. Live ChatGPT rendering, actual context attachment and browser targeting remain unverified. |
| Recording | Available with limits | Each capture opens a clean Chromium page. The desktop path supports local HTTP only. It does not watch an existing signed-in tab, save source automatically or capture every interaction. Hook captures require monitoring to be enabled for a project. |
| Data handling | Checked at tool boundary | The [profile test](../scripts/verify-install.mjs) found comparison images in panel metadata and no base64 in the text response. The desktop test checked redaction, blocked POST, invalid URLs, cross-workspace checkpoint rejection and omission of raw hook input. Host transport beyond this boundary was not audited. |
| Isolation | Passed in separate fixtures | [Windows and Docker canaries](evidence/phase1-verification.json) verified disposable edits, denied original writes, denied external canary reads, blocked test network requests and process cleanup. No unrestricted fallback was allowed. |
| Approval and restore | Library only | The [checkout suite](evidence/phase7-e2e-report.json) exercised partial acceptance, staged and uncommitted work preservation, rejection and restore. The [proposal test](../packages/isolation/src/proposal-engine.test.ts) also verifies stale or modified previews are refused. Desktop decisions are annotations and cannot apply changes. |
| Coverage and replay | Library only | The [coverage suite](evidence/phase6-coverage-replay-report.json) exercises static, SSR, multi-app and non-Git fixtures, expected missing or broken routes, skipped mutations and offline reconstruction. |
| Long sessions | Open | No multi-hour soak or sustained desktop monitoring was completed. |

## Live desktop checklist

1. Follow the [setup guide](setup-and-limits.md) to start a development page. Open Visual Change Review from a new local project chat. Confirm the panel displays the correct directory and an empty history for a new project.
2. Capture a baseline, edit one visible button, capture again and inspect the matching DOM change and pixel comparison. Attach the selected button and verify the intended chat receives its context.
3. Review the four hook commands in Settings > Hooks. After approval, run `npm run verify:install -- --hooks` to check delivery. Enable monitoring, perform a normal edit, load history and check for a new code_edit entry. Pause monitoring and verify further edits stop producing entries.
4. Test Open in browser and confirm the intended browser opens. Check that the comparison remains selected. Reopen the panel and verify saved history remains available.
