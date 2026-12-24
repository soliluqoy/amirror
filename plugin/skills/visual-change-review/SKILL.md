---
name: visual-change-review
description: Open the Visual Change Review conversation panel, inspect tracked checkpoints, and handle isolated UI revision requests from selected canvas elements.
---

# Visual Change Review

- For ordinary coding requests in chat, modify the working project normally; automatic history capture runs in the background.
- For requests originating from a Visual Change Review canvas selection, NEVER modify the working project directly. Run edits only inside the isolated workspace copy and wait for explicit user approval of the rebuilt preview.
- Use `vcr_open_panel` to open the side-by-side comparison panel and `vcr_status` to check monitored apps and active spans.
