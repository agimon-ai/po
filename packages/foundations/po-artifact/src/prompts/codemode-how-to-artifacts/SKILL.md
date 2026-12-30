---
name: codemode-how-to-artifacts
description: Move session artifacts into a space (Personal, or one an auth plugin adds) only when asked.
---

# Use Artifacts

Discover `artifacts` for signatures, then call `artifacts.moveToSpace({ path, space? })` through `exec`. Hosts without code mode retain `artifacts_move_to_space({ path, space? })`. Both require human approval and exist only while po-space is installed.

- Move into a space only when the person asks. Ordinary deliverables stay in the session folder.
- Supply a path relative to the current session artifact folder, not an absolute path or another session's file.
- Leave `space` out for Personal. Name another space only by an id listed under "Space folders" in your instructions; an unknown or refused space fails with 404.
- Reference space files as `@space:<id>/<path>`. Older messages use `@artifact:host/<path>`, which means `@space:personal/<path>`.
- Read a space file before editing it. An edit changes that file everywhere the space is used.
- A move never overwrites. On a name clash, ask the person to rename. Do not overwrite or delete the existing space file to bypass the clash.
- A `partial` result means the file is in the space and the session copy was kept. Report that state rather than claiming the session copy was removed.
