# Visual change review for web apps in ChatGPT desktop

[Project guide](README.md) · [Source Page](https://chatgpt.com/space/page_73e06e5ba1c08191a91dc730f6895ade) · Revision 23

Review how an app changed over a long stretch of work. Select a section in the preview and ask ChatGPT to revise it, just as you would select a passage in a document.

[Read the complete engineering blueprint](ENGINEERING-BLUEPRINT.md)

## In scope

- Build the first release for personal use on the local desktop. Keep the comparison engine independent of desktop integration so a later public release can use a different capture mechanism.
- Support web apps with accessible source code, including existing projects. The first version targets web apps across frameworks.
- Compare saved views immediately in a ChatGPT desktop canvas. Each successful visual capture includes a screenshot and page structure for selecting elements without rebuilding the app.
- Run the live app inside the canvas when possible. If embedding fails, automatically open the live view in the built-in browser. Keep comparisons, navigation and approvals in the canvas.
- Launch older versions on demand when the source, dependencies and required data are available. Keep the saved view accessible even when a version cannot run.

### Automatic tracking

- Automatically start tracking every web app detected in a desktop project, including in new chats. No per-project activation is required.
- Track ordinary ChatGPT coding requests automatically. They can change the working project directly without a visual approval step.
- If the app is offline, preserve its source before the first edit, including uncommitted work saved on disk. Let development continue without waiting for the app to start. Automatically try to reconstruct the earlier view later and label it as reconstructed.
- Save every distinct visual change that stabilizes in a monitored view. Include source changes, navigation, user interactions and live data refreshes even when the code stays the same. Returning to a previous appearance creates a new timeline event.
- Let the user take a manual snapshot at any time.
- Retry failed captures automatically and keep whatever was saved. Show warnings and gaps in the timeline. Alert the user when a failure persists or threatens further recording. Keep ordinary development running.

### Permanent history and privacy

- Keep every automatic checkpoint and manual snapshot for the project across chats and restarts until the user explicitly deletes it. Never expire older versions or prune similar captures.
- Store all project histories in one configurable local folder outside the projects. Share identical files across checkpoints and projects. Support backup, project export and restore.
- Prioritize reproducibility even when storage grows. Preserve source, assets, dependency manifests, lockfiles, available dependency files and build outputs alongside visual captures. Include only explicitly approved local test data.
- Preserve local visuals as displayed by default. Let the user manually exclude pages, elements and regions. Apply those rules to screenshots and corresponding element data before saving.

### Visual comparison and coverage

- Show Before and After side by side with synchronized scrolling. Highlight corresponding elements so reviewers can see exactly what changed.
- Provide a change navigator grouped by section. Let reviewers jump to a difference, move to the next or previous one, request a revision, and accept or reject changes.
- Automatically compare the current view and check responsive layouts on pages likely to share affected components or styles.
- Let reviewers add pages and app states to the comparison or request a full scan.

### Selected edits and approval

- Attach a change request to a specific section of a web app.
- Automatically attach relevant current and historical screenshots, element structure, source references and surrounding context to canvas requests. Let the reviewer inspect and expand the selection before sending. Respect manual exclusions.
- Apply an edit only to the selected instance by default. Let the reviewer explicitly expand the scope to a section, all instances of a component, or a global style. Shared code alone does not authorize a wider change.
- Preview edits requested through the canvas in isolation. Keep the actual project untouched until the reviewer accepts. Rejecting the preview leaves the project unchanged.
- Support both restricted Windows execution and Docker for isolated previews. Use native execution for compatible Windows projects and disposable containers for reproducible builds when appropriate.
- Let reviewers accept or reject individual changes, entire sections, or the full proposal. Group dependent edits when necessary and explain the dependency.
- Rebuild the preview from the selected changes. Show the combined result for final approval before applying it.

## Existing tools and design proposals

[OpenAI plugin extensions](https://developers.openai.com/plugins/build/extensions) support a panel beside chat and annotations in the message composer. Verify that a selection in the panel reaches the right chat on desktop. The [built-in browser](https://developers.openai.com/blog/how-i-stay-in-the-flow-with-ultrafast) already lets users point at an element to request an edit.

[Chromatic](https://www.chromatic.com/docs/branching-and-baselines/) tracks comparison baselines. A similar approach could preserve the starting version and let reviewers compare it with any later checkpoint, even after reopening the project.

### Storage and replay

**Keep history independent of the panel.** [OpenAI’s guidance on state](https://developers.openai.com/plugins/build/chatgpt-ui) explains why the panel cannot reliably retain history across sessions. Use a stable project identifier in the central store so a moved project can reconnect to its timeline.

**Verify portable backups.** Export one project that shares dependencies with another. Restore it into an empty store with the original folder disconnected. Compare checkpoint counts, open the oldest and newest views, and verify all referenced files are present. Check that the export contains no unrelated project records.

**Share unchanged files.** Following [Git’s storage model](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects), give each checkpoint its own file list and store identical file contents once. Editing a stylesheet should not duplicate an unchanged dependency tree. If storage runs out, flag the missed capture and preserve prior history. Delete one test checkpoint and verify the other still opens.

**Verify historical replay.** Record the operating system, architecture, runtime, browser and build versions. Try reopening an old build offline after changing dependencies. Report missing inputs or incompatible versions alongside the checkpoint. External services and live data can still prevent exact replay.

### Privacy and chat context

**Proposed privacy safeguards.** Exclude credentials, session cookies and production databases. Check generated files as well as source because [Next.js can embed environment values in browser bundles](https://nextjs.org/docs/pages/guides/environment-variables). Flag skipped files and their impact on replay.

**Test privacy rules.** Exclude a customer address and capture the page at two screen sizes. Verify the address is absent from saved images, element text, thumbnails and exported views. Explain that changing a rule does not erase earlier snapshots.

**Separate review from chat.** [OpenAI’s tool result reference](https://developers.openai.com/plugins/reference) distinguishes data shown only to a component from content the model receives. That distinction alone does not guarantee local processing. Verify the desktop data path before promising that raw captures stay on the device.

### Desktop integration and recording

[OpenAI’s plugin packaging guide](https://developers.openai.com/plugins/build/plugins) allows manually installed desktop plugins to run lifecycle hooks after the user reviews and trusts them. These hooks can signal when work starts or ends. Packages containing them are ineligible for the public plugin directory. Test automatic capture on the intended desktop installation. Show missing baselines and gaps in tracking.

**Start tracking before editing.** Test [session and tool events](https://learn.chatgpt.com/docs/hooks) on startup and resume. Detect apps in the active workspace, including several apps in one repository. When the app is running, capture the original view or verify an existing capture matches. Show when an app cannot run or tracking is unavailable. Test a new chat that starts with an edit request before the panel has opened.

**Separate capture from review.** The desktop integration sends the project, version, page state, screen size and captured view to the comparison engine. The review panel uses the same saved versions regardless of what triggered the capture. Test this by comparing a manual snapshot with an automatic one after restarting the app.

**Detect stable views.** Start with [Playwright’s consecutive screenshot check](https://playwright.dev/docs/api/class-pageassertions#page-assertions-to-have-screenshot). Compare each settled view with the immediately preceding one in that session. Keep timeline events separate from comparisons between equivalent pages. Test opening a modal, closing it and reopening it. All three events should survive a restart.

**Handle live content.** Monitor the rendered app independently of coding events. A clock that settles between one-second updates could generate 3,600 checkpoints per hour. Share unchanged files and offer filters for code edits, navigation, interactions and data updates. Keep events whose cause is unknown.

**Test recording limits.** Run a live counter alongside an animation. Check whether a stable region can be recorded while another keeps moving. Measure missed states and storage growth. Flag recording gaps when the recorder falls behind. A source rebuild cannot recover a transient value that was never saved.

### Finding and navigating differences

[Percy](https://www.browserstack.com/docs/percy/visual-testing-workflows/view-percy-build-results/intelli-ignore) accounts for layout shifts. A useful test would add a tall banner and change one button far below it. The review should distinguish the button edit from unchanged sections pushed down by the banner.

**Navigate long pages.** Select the button in the change list. Align both views on that button even though the new banner pushed it down. Selecting the added banner should show its insertion point in Before. Keep the reviewer’s place when switching between the list and the preview.

[Vercel Comments](https://vercel.com/docs/comments) ties feedback to a preview. Keep each request linked to the version the reviewer saw and flag any target that can no longer be identified.

For example, a reviewer selects the old checkout button and asks to restore its outline. Highlight the proposed match in the current checkout. If two buttons match, ask the reviewer to pick one. If the original is gone, offer to select a replacement or request that it be added back. This follows [Playwright’s approach to ambiguous matches](https://playwright.dev/docs/locators#strictness).

**Check the scope of an edit.** Ask for a larger price on Product B. Compare all three cards before and after. If Product A also changes, flag it separately. List the pages and screen sizes checked so the reviewer knows what remains unverified. If the change requires a wider scope, pause and explain why.

**Report gaps in coverage.** For a shared navigation change, use source references and earlier captures to find affected pages. Compare matching page states at the same screen size. Label missing baselines, failed captures and unchecked views separately. A full scan should list which routes and configured states it could reach. Avoid actions that submit real orders or change live data.

### Protecting work during review

**Protect newer work.** Start the preview from the current project, including changes saved on disk but not yet committed. If a reviewer changes the same file during review, regenerate the preview against the latest version and ask for approval again. Test that the reviewer’s changes survive both acceptance and rejection.

**Test partial acceptance.** Keep a new navigation layout and its required mobile menu fix, but reject the color change. Rebuild the selected changes in isolation. Verify the old colors remain and the menu still opens on mobile. If the result fails, keep the project unchanged and offer a revised preview.

**Enforce the review boundary.** Run canvas edits in a separate workspace with write access restricted to that copy. A conversation panel alone cannot guarantee isolation. See [Codex sandbox settings](https://learn.chatgpt.com/docs/sandboxing). Have the local service check that the approved revision still matches the preview and the project before applying it once. Preserve staged changes and test rejection with untracked files present.

**Test both workflows in one chat.** Request a header change in ordinary chat. It should appear in the working project and history. Then select that header in the canvas, request another change and reject it. Verify the first edit remains and the rejected edit never reached the project.

## Proposed workflow for a canvas edit

1. Select the old checkout button and ask to restore its outline. Show the matched current button and the two cropped views. Include the checkpoint IDs, intended scope and relevant source references. Keep unrelated checkout data out of the request.

2. Send the request to an editor restricted to a copy of the current project. Keep the original functionality. If the editor cannot be isolated, stop the canvas edit and explain why.

3. Compare the proposed result with the current project. Check nearby controls and other pages using that button. Show any differences outside the selection and list untested views.

4. Rebuild the selected changes, verify the project has not changed, then apply the approved revision once. Save a new checkpoint and link it to the request.

## Desktop compatibility and historical replay

**Verify the browser handoff on desktop.** [OpenAI’s UI guide](https://developers.openai.com/plugins/build/chatgpt-ui) describes restrictions on embedded pages. The [plugin reference](https://developers.openai.com/plugins/reference) documents opening a browser link. Targeting the built-in browser automatically and restoring an authenticated session remain unverified.

**Test a blocked checkout page.** Keep the checkpoint pair, selected change and pending decisions in the review panel. Open the same route in the browser and check that the right proposal loads. If the browser requires sign-in, keep the review available. Recheck the selected element after navigation. If automatic opening fails, offer a direct link and explain the limitation.

**Keep original captures separate from rebuilt previews.** Open historical snapshots without running old code. When rebuilding, use an isolated environment with test data and no production credentials.

**Test an offline start.** Stop the app with a saved, uncommitted header change. Start a new chat and edit the header again. Verify the first checkpoint retains the earlier source. If dependencies are unavailable, show “Source saved · Preview unavailable” and offer a retry. A successful retry adds a labeled reconstruction to that checkpoint without replacing the original source.

## Recovery and verification

**Show what survived.** Use separate labels for captured, reconstructed, partial, source only, failed and recording gap. A retry that captures the current view gets its actual timestamp. It cannot fill an earlier gap unless the original evidence is available.

**Keep ordinary work moving.** Simulate a failed build followed by recovery, expired login and a full disk. Retry transient failures with increasing delays. Group repeat warnings, alert immediately when recording stops and show when it resumes. Verify earlier checkpoints remain readable.

**Preserve approval.** If the final preview cannot render, keep the proposal pending and offer to retry. Never apply an unseen revision. A failed capture after a successful apply should retry recording only, without applying the patch again.

## Release checks

Validate the desktop panel, recording fidelity and both isolation methods before relying on them. Complete the seven phases in the engineering blueprint. The final demonstration must reopen a long session in another chat, locate a changed control, accept only its requested revision and restore the project history from backup.
