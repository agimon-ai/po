# Po Brain

[Back to Po](../README.md)

**Po Brain** (`packages/modes/po-help`) is Po's live capability map and interactive inspector for what a session, workspace, or host can see and do. Instead of forcing an assistant or developer to guess which capabilities are active, which ones can be turned on, or how they connect, Po Brain exposes the live capability graph and lets people inspect, preview, and act on nodes directly.

## Inspection and interactive actions

Po Brain combines safe, read-only queries for assistants with interactive controls in the Brain view and HTTP API:

- **Read-only code-mode queries:** Any session (even with Help mode off or in Plan mode) can query the live capability graph to list active capabilities, trace related tools or skills, inspect services and slots, or read prompt sections without triggering side effects.
- **Interactive node actions:** Plugins can contribute action buttons to matching nodes in the Session Brain inspector (for example, managing outbound MCP servers, opening session MCP connections, or jumping to peer sessions).
- **Prompt previews and layout simulation:** The Brain view and API support previewing candidate prompt edits against a live revision and toggling workspace or session graph simulation state.
- **Activation and self-improvement paths:** Inactive modes, plugins, workspace extension layers, and scaffolds appear in the graph with their approval-gated activation paths. In Help mode, Brain also surfaces self-improvement proposals paired with sync, reload, and rollback workflows.

## Runtime execution vs Po Brain inspection

Po separates **runtime execution dependencies** from **Po Brain inspection**:

- **Runtime execution** uses typed service contracts provided by the host (Node.js local host, Cloudflare Workers and Durable Objects, web client, or native client). Packages never branch on ambient `process.env` or `node:fs` inside runtime source code.
- **Po Brain inspection** reads registered services, slots, hooks, skills, and peers from the host without running side-effecting tools.

## Graph scopes

Po Brain models capabilities across seven connected scopes:

1. **Backend services and extension points:** Host-provided services, mounted plugins, and named slots where plugins register behavior.
2. **Web client composition:** Active web panels, routes, themes, and UI templates.
3. **Native client composition:** iOS and Android surfaces, push approval handlers, and Live Activity bindings.
4. **Lifecycle and hooks:** Registration order, session start, turn, and compaction hooks, and plugin scope boundaries.
5. **Prompt assembly:** Active prompt sections, per-section text, and live prompt edit previews.
6. **Skills catalog:** Both active skills and skills belonging to unselected plugins or workspace extension layers.
7. **Peer and org-chart topology:** Reachable peer workspaces, session links, and their decision boundaries.

## Discovering unavailable or unselected capabilities

One of Po Brain's primary jobs is answering _"why can't I do X right now?"_ in three steps or fewer:

- **Unselected plugin or extension layer:** Querying related capabilities, the plugin catalog, or workspace extension layers shows capabilities that are installed or configured for the workspace but not yet turned on for the current session. Enabling one still requires explicit human approval.
- **Platform-excluded capability:** On Cloudflare Workers and Durable Objects, the cloud parity policy marks local-only capabilities (local stdio MCP servers, local lint, local sandbox, computer use, and host-owned auth) as unavailable by platform policy rather than failing with opaque runtime errors.

## Discovering proactive intelligence contributors

Background intelligence contributors can be discovered in three steps even with Help mode off. Discovery reads only public summary metadata (the contributor's ID, owning package, what kinds of checks it registers, whether it is available, and its usage guide) without running data collection or exposing private signals, evidence, or organization names:

1. Read the session capability graph to find the intelligence service and its query namespace.
2. Inspect that node and its related entries to see the owning package, registered contributors, inspection namespaces, and usage guide.
3. Load the pinned usage guide or call the intelligence query tools to inspect authorized results safely.

Third-party plugins can register their own intelligence contributors against [`@agimon-ai/po-core`](../packages/core/po-core/README.md) without depending on Help mode; use the scaffold templates to generate the boilerplate.

## Related guides

- [Po Architecture](architecture.md)
- [Po Framework](framework.md)
- [Platform Matrix](platforms.md)
