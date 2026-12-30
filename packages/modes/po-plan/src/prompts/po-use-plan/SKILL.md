---
name: po-use-plan
description: Use Po Pi Plan to draft reviewable normal or custom plans, persist them, and exit safely.
---

# Use Po Pi Plan

Use Plan when the user wants investigation and a reviewable implementation plan before repository changes.

## Remote MCP workflow

Call `load_context` to inspect the bound session and its active modes.
Use the available inspection tools to investigate and present the complete plan
as visible Markdown. Separate verified facts from hypotheses.

When Plan mode is already active, call `write_plan` with that exact text in the
`markdown` argument. Use the returned path with `read` to verify the saved text.
The host file is not a downloadable ChatGPT attachment. Do not substitute local
transcript content or claim that saving authorizes implementation.

When Plan mode is inactive, present the plan in chat and explain that persistence
requires the user to activate Plan mode in Po. Do not change modes through
Bash or a hidden interface to bypass that gate.

`complete_plan` requests approval in the local Po UI, not in ChatGPT. Only use
it when the user intends to review there. An explicit instruction in chat does
not itself exit server Plan mode. Do not simulate approval or bypass mode gates.
During autonomous Voice, the headless UI-only `complete_plan` tool is unavailable.
Supply Markdown to `write_plan`; it will not open a UI input dialog in that mode.
Present the plan and wait for explicit user direction, never approve it yourself.
Use repository inspection directly and do not launch background subagents through this remote workflow.

## Local Po workflow

The local TUI uses `SPC p e` to enter Plan mode. This is a local shortcut, not a
remote tool. The local no-argument `write_plan` reads the visible plan from its
own session. `complete_plan` requires the user's explicit exit-or-continue choice: it submits a durable approval at once and returns a pending receipt, so end the turn and let Po resume you when the person decides. Never poll or call it again while it is pending. With code mode, `write_plan` runs as `plan.writePlan()` in exec (see `codemode-how-to-plan`); `complete_plan` stays a direct tool.
When the user approves the exit and Goal mode is installed with no goal running, `complete_plan` starts a goal to implement the saved plan. Keep working until every step and task is done and verified; the goal checker, not you, decides when it is complete.

Exploration tools, code-mode namespaces, and inspection tools stay available while Plan is active. The main agent may also run `bash` for read-only diagnostics; Plan subagents get only `read`, `grep`, `find`, and `ls` and cannot run `bash`. Write and edit tools are blocked: workspace files and session artifacts remain read-only, except when saving the plan through `write_plan`. Code-mode members that declare a write effect are blocked unless every output path they write stays inside the session temporary folder. When a session temporary folder is available, `write`, `edit`, `fs.*`, and `canvas.*` (`temporary:<path>.canvas.json` boards and `temporary:<path>.png` exports) may create and edit scratch files strictly inside that temporary folder. If exit restoration fails, report the failure and continue planning without starting implementation.
