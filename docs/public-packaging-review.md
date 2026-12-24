# Public Distribution & Packaging Review

This memo evaluates what must change before proposing a **public release** of Visual Change Review in the OpenAI universal plugin directory, separate from the personal desktop release.

## 1. Current Personal-Release Constraints Blocking Public Directory Submission

1. **Trusted Lifecycle Hooks (`hooks.json` / `plugin.json` hooks):**
   - OpenAI plugin packaging guidance explicitly marks packages containing local lifecycle command hooks (`SessionStart`, `PreToolUse`, `PostToolUse`) as **ineligible** for the universal public plugin directory because they execute arbitrary local host commands.
   - **Public alternative:** Remove bundled command hooks; rely on explicit MCP tool invocation, IDE/editor extension events, or opt-in local CLI watchers documented separately.
2. **Desktop-Only Local `stdio` MCP Server (`requires_local_executor: true`):**
   - Public directory submission of local `stdio` MCP plugins requires organization allowlisting and cannot run in ChatGPT web-only / cloud-only threads.
   - **Public alternative:** Either obtain OpenAI desktop-only plugin allowlisting with signed binaries, or ship a lightweight local companion CLI/daemon that pairs with a hosted/standard MCP App panel.
3. **Host Isolation Prerequisites:**
   - The personal release compiles `VcrAppContainerRunner.exe` locally via built-in Windows `csc.exe` and relies on local Docker Desktop.
   - **Public alternative:** Ship Authenticode-signed native isolation helpers (Windows AppContainer, macOS Seatbelt, Linux Bubblewrap) plus verified container digests.

## 2. Architecture Ready for Public Reuse

- **`@vcr/contracts`**, **`@vcr/store`**, and **`@vcr/diff-engine`** have **zero dependency** on OpenAI desktop APIs, hooks, or MCP transport.
- A later public release can swap `@vcr/mcp-adapter` and the capture trigger mechanism while reusing the entire durable SQLite+CAS history store, layout-shift-aware diff engine, source mapper, privacy redactor, and isolated proposal/apply engine unchanged.
