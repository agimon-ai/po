# @agimon-ai/po-computer-use

Session-scoped semantic computer control through the Po Desktop capability.

## Requirements

- Node.js 24 or newer
- A supported packaged macOS Po Desktop with native Computer Use permissions
- The Pi version declared by this package's peer dependencies

## Use

In Desktop, enable Computer Use in host settings, then select the default-off **Computer Use** mode. When the agent needs control, it asks for a window or the whole desktop, and for only what the task needs: to see, to control, or to record. Approve once from an owner-authenticated client. The computer-use Activity card monitors the live grant and offers Stop; there is no separate setup form. Only one session can hold a live Desktop run. Remote activation does not bypass Desktop opt-in or grant checks. To stop from another app on macOS, press **Cmd+Shift+Esc**. If macOS cannot register the shortcut, use **Computer Use → Stop Computer Use** in Po Desktop or stop from Activity.

The `computer-use` mode exposes Activate, Deactivate, and Doctor actions. `/computer-use` reports the current state. If Doctor reports missing permissions, grant Accessibility and Screen & System Audio Recording on the Mac running Desktop, then rerun Doctor. See [Remote computer use](./docs/remote-computer-use.md) for approval and stop cues.

In code mode, the `computer` namespace is the primary agent surface (and `codemode-how-to-computer-use` is listed whenever the mode is selected):

- `computer.targets()` lists candidate windows and `computer.request()` asks for human approval.
- During an active grant, `computer.state()` observes the authorized target and returns a semantic snapshot (`computer.state({ save: true })` saves the screenshot in session artifacts under `computer-use/<run>/` and returns its `artifact:` path in `screenshotArtifact`).
- `computer.act()` performs one of the semantic actions advertised for an element in a current snapshot. Approved-window grants use the bundled, unmodified agent-desktop CLI and show a visual agent cursor. The cursor is not a separate keyboard or mouse. Whole-desktop grants continue to use the Swift backend for cross-app, Dock, and menu-bar behavior.
- `computer.run({ scriptPath, input, trusted?, includeScreenshot? })` executes a reusable JavaScript or erasable TypeScript function and its relative helpers in a restricted runtime, then returns a fresh semantic observation.
- `computer.stop()` ends the active grant.

Hosts without code mode expose the direct tools `computer_targets`, `computer_request`, `computer_state`, `computer_action`, and `computer_exec`.

Po's Swift helper records MP4 and audio. Finished recordings are copied into session artifacts under `computer-use/` in bounded ranges. For a window grant, an approved request for extra trace capture also keeps bounded JSONL action metadata and PNGs of that window. The trace does not contain element refs, entered text, or raw CLI debug output. Recording and tracing stop before sensitive input can be sent. Treat these artifacts as private desktop content.
Generated functions receive the authorized program API, JSON input, bounded logging, and cancellation. They do not receive Node or filesystem access. Script-internal observations omit screenshots by default, and `includeScreenshot: true` requests an image explicitly. Full Node execution requires both `trusted: true` and an exact host-configured `PO_COMPUTER_USE_SCRIPT_PATHS` allowlist. Trusted scripts remain unsandboxed, including their imported dependencies. See [Author computer functions](./docs/computer-scripts.md) for the contract, limits, trust boundary, and examples.

Disabling the mode or host opt-in, stopping control, or Desktop disconnection stops further actions. An approval does not change who can access the session. The owner can monitor or stop control from the same signed-in browser that approved it.

## Public API

```ts
import { ComputerScriptRunner, createComputerUseSessionClient } from '@agimon-ai/po-computer-use';
import type { ComputerScriptRun } from '@agimon-ai/po-computer-use';
```

The session-scoped server plugin owns the agent and hub routes. Their host-issued context tokens remain opaque and session-bound inside the request broker.

## Development

```bash
pnpm fixcode
pnpm typecheck
pnpm test
pnpm build
```

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).

The package root exports createComputerUseChannel for hosts testing the desktop channel.
