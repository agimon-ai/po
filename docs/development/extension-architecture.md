# Extension architecture

[Back to Po development](README.md)

Almost every capability in Po is packaged as an extension. A single package can colocate its backend runtime, code-mode namespace, skills, database migrations, and web or native UI views.

## Folder layout and derived entry points

Only `src/extensions/` (or singular `src/extension/`) matters to the Po builder. Following a convention similar to Next.js and TanStack Start, the builder reads the folder path and filename inside `src/extensions/` to construct server, web, native, MCP, and `package.json` entry points automatically:

- **Groups `(name)/`:** Organizational folders that do not add a path segment, while their contents are still scanned. `(backend)/` and `(frontend)/` are reserved groups that select the build side; other `(group)/` folders group related files without changing routes or scopes.
- **Private folders `_<dir>/`:** Colocation directories (such as `_lib/` or `_components/`) that are not part of the Po build. The builder ignores them completely so local helpers can live next to routed files.
- **Scopes and gates:** `src/extensions/` is `host` scope, `workspaces/` is `workspace` scope, and `workspaces/sessions/` is `session` scope. Optional `mode/<id>/` and `domain/<id>/` folders gate contributions to a mode or domain.
- **Surfaces and filenames:** Surface folders (`contract/`, `api/`, `channel/`, `method/`, `tool/`, `skill/`, `hook/`, `model/`, `slot/`, `fill/`, `action/`, `template/`) declare the contribution kind, and filenames follow `{name}[.{target}][.{platform}].{ext}` (with `root` for scope setup, `route` and `[param]`/`[...catchall]` under `api/`, and `.target` naming the slot on `fill/` and `action/`). Platform suffixes are `server` and `mcp` on backend, and `web`, `native`, `ios`, `android`, and `desktop` on frontend. Files with `.test`, `.spec`, `.stories`, or `.edge` infixes are skipped by standard routing.

Outside `src/extensions/`, how you structure package internals is up to you. Within this monorepo, packages follow a consistent internal layout:

- `src/services/`: pure business logic and Effect service implementations, separated from framework wiring.
- `src/schemas/`: validation schemas for tool inputs, API contracts, and service payloads.
- `src/types/`: public TypeScript interfaces and port contracts.
- `src/constants/`: shared IDs, command names, and tool names.
- `src/prompts/`: package-owned skills (`SKILL.md` directories) loaded on demand.
- `src/extensions/(backend)/model/`: one `<name>.sqlite.server.ts` per model. Add `<name>.postgres.server.ts` for every model or none. The build writes migrations under `drizzle/`.

## Declarative routed definitions

Extensions register behavior declaratively using factory helpers from `@agimon-ai/po-core/pluginAbi` rather than calling imperative registration APIs:

- `defineRoot`: mounts scope-level services, registers shared host services, or attaches cleanup finalizers.
- `defineCommand`: registers a slash command for sessions.
- `defineHook`: subscribes to a lifecycle event at an explicit stage or relative order.
- `defineRoute`: exposes an HTTP endpoint on the server.

Declare required service contracts through `inject` and `readiness` (`defineReadinessContract`) so the runtime manages startup order, dependency resolution, and readiness without manual retry or polling loops.

## Host-neutral runtime code

Runtime code under `src/` must stay portable across local Node hosts and Cloudflare Workers/Durable Objects:

- Depend on injected Effect service contracts bound by the host rather than reading ambient `process.env`, `node:fs`, or `node:os`.
- Use the session's admitted environment and home directory with filesystem readers.
- When a module needs a separate edge implementation, match the exports of `X.edge.ts` to `X.ts`; keep Node-only synchronous helpers in `sync.ts`.
- Any service advertised as a standard-library replacement (such as intercepted `node:fs` or `node:path`) must preserve standard signatures, option semantics, return shapes, and errors for its supported subset, failing explicitly on unsupported options before mutating anything. Purpose-built Po services stay distinct contracts.

## Public contracts and package boundaries

Packages communicate only through explicit public exports, never by reaching into another package's internal files. Importing a contract must never activate its provider.

Within the Po monorepo, Po-to-Po dependencies use `workspace:*`, while external dependencies use published npm versions. See [Po Framework](../framework.md) for the core, foundation, and layer hierarchy, and [Contributing](../../CONTRIBUTING.md#choose-the-right-package) for where new packages belong.

## UI customization: slots, regions, and templates

Built-in web and native interfaces are replaceable defaults:

- **Slots and fills:** Extensions contribute panels, tool cards, settings sections, or activity views into named slots exported by host UI packages.
- **Regions:** Extensions can wrap or replace named UI regions.
- **Templates and themes:** An extension can ship a custom web or native workspace template and theme. Web and native templates are selected independently.

Region and template overrides fall back to the default view if they throw at runtime so core trust, approval, and connection controls remain usable. DOM-free state is shared across web and native; only explicit native modules enter the mobile bundle.

## Code-mode plugins

Extensions that expose capabilities to agents in code mode follow four rules:

1. **One implementation:** Share the underlying logic between any standalone tool and its code-mode namespace rather than duplicating behavior.
2. **Bind per run:** Bind namespace methods to the active run context and return structured, detached results.
3. **Respect subagent boundaries:** Subagents inherit the parent session's restrictions. Operations that require the person's direct presence or act for the main agent must set `mainAgentOnly: true`.
4. **Ship a pinned usage skill:** Include a `SKILL.md` guide beside the capability and declare `when` and `access` metadata so agents discover it through Po Brain and load instructions on demand.

## Further reading

- [Runtime, scopes, and configuration](runtime-and-scopes.md)
- [Create a personal Po plugin](../guide/create-personal-plugin.md)
- [Po Framework](../framework.md)
