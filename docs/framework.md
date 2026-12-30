# Po Framework

[Back to Po](../README.md)

Po is a full-stack plugin framework for building agent applications across server, web, and mobile from a single package layout. Instead of wiring separate backend services, frontend apps, and agent tools by hand, you package each capability as a self-contained extension and compose an application by selecting layers, domains, and templates.

## What the framework offers

- **Scoped dependency injection and lifecycle:** A three-tier server tree (`host`, `workspace`, and `session`) built on Effect services and scopes. Services propagate downward, resolve at the nearest provider, and clean up automatically when a scope closes.
- **Full-stack plugin model:** One package can ship server routes, background services, database migrations, agent tools, code-mode namespaces, on-demand skills, and web or native UI views together.
- **Host-neutral runtime contracts:** Runtime code depends on injected service contracts rather than direct Node.js globals, so the same extension runs on a local Node host or on Cloudflare Workers and Durable Objects.
- **Replaceable UI composition:** Web and native interfaces are built from named slots, replaceable regions, and swappable workspace templates and themes, with fallback to defaults if a custom view fails.
- **Built-in capability discovery:** Every mounted service, slot, hook, skill, tool, and UI contribution is indexed in a read-only runtime graph (Po Brain) so developers and agents can inspect what an application contains.
- **Scaffolding and architectural lint:** Template scaffolding generates compliant extensions, and Po Lint checks folder layout, public export boundaries, and runtime portability rules automatically.

## Plugin architecture

Every feature in Po is built as a plugin that mounts into the host, workspace, or session tree.

- **Explicit boundaries:** Each plugin runs in its own Effect scope and talks to other plugins only through declared public exports and typed service contracts. Importing a contract never activates its provider.
- **Declarative registration:** Plugins declare roots, HTTP routes, commands, hooks, tools, slots, and UI fills with small factory helpers (`defineRoot`, `defineRoute`, `defineCommand`, `defineHook`) instead of imperative startup code. Required services and readiness contracts are declared up front so the runtime handles startup order, dependency resolution, and teardown.
- **Cross-surface colocation:** Server handlers, agent tools and skills, and frontend components live in the same package. Client builds include only explicit web or native files, keeping server code out of browser and mobile bundles.
- **Safe reload:** Server packages load from built output. Running sessions keep their loaded version while host and workspace scopes can pick up updated builds at safe checkpoints.

## Folder-based extension layout

Po uses a folder convention similar to Next.js and TanStack Start to discover extension entry points. Only `src/extensions/` (or singular `src/extension/`) matters to the Po builder: it reads the folder path and filename inside that directory to generate server, web, native, MCP, and `package.json` entry points automatically. How you organize the rest of your package is up to you.

```text
src/extensions/
  (backend)/
    root.server.ts                 # host-scoped services and lifecycle
    contract/                      # service contracts provided at this scope
    api/[id]/route.server.ts       # HTTP route with dynamic segment
    channel/                       # server channels and realtime events
    method/                        # RPC methods
    model/                         # SQLite model and optional PostgreSQL model
    _lib/                          # private colocated helpers (ignored by builder)
  (frontend)/
    slot/                          # named UI slots other plugins can fill
    fill/Card.target.web.tsx       # UI fill targeting another plugin's slot
    action/                        # targeted UI actions
    setting/                       # settings panels
    template/                      # custom web or native workspace templates
    _components/                   # private colocated UI helpers (ignored by builder)
  workspaces/
    (backend)/                     # workspace-scoped backend contributions
    (frontend)/                    # workspace-scoped UI contributions
    sessions/
      (backend)/                   # session-scoped root, tools, skills, hooks, routes
      (frontend)/                  # session-scoped UI fills, slots, tool renderers
```

The builder reads six conventions from this tree:

1. **Route groups `(name)/`:** Parenthesized folders organize files without adding a path segment, like route groups in Next.js or TanStack Start. `(backend)/` and `(frontend)/` are reserved groups that also select the build side; any other `(group)/` folder is purely organizational and its contents are still scanned.
2. **Private folders `_<dir>/`:** Any folder starting with `_` (such as `_lib/` or `_components/`) is for colocation only. It is not part of the Po build: the builder skips it completely so helper modules can live next to extensions without becoming routed entries.
3. **Scope folders:** Files directly under `src/extensions/` mount at `host` scope, `workspaces/` mounts at `workspace` scope, and `workspaces/sessions/` mounts at `session` scope.
4. **Gate folders:** `mode/<id>/` and `domain/<id>/` restrict the contributions beneath them to that mode or domain.
5. **Surface folders and route segments:** Folder names declare the contribution kind (`contract/`, `api/`, `channel/`, `method/`, `tool/`, `skill/`, `hook/`, `command/`, `model/`, `slot/`, `fill/`, `action/`, `setting/`, `template/`, `theme/`). Inside `api/`, subfolders spell the URL path, with `[param]/` and `[...catchall]/` for dynamic segments and `route.server.ts` as the leaf handler.
6. **Filename grammar `{name}[.{target}][.{platform}].{ext}`:** `name` is the contribution identity (or `root` for scope setup and `route` for an HTTP endpoint). Targeted surfaces (`fill/` and `action/`) include a `.target` segment naming the slot or surface they attach to. The `.platform` suffix selects the runtime (`server` or `mcp` on backend; `web`, `native`, `ios`, `android`, or `desktop` on frontend). Files containing `.test`, `.spec`, `.stories`, or `.edge` are excluded from normal routing (`.edge` supplies an alternate Cloudflare Workers implementation).

## How plugins work together

The same folder conventions define how one Po plugin integrates with another without tight coupling or manual wiring:

- **Backend services (`contract/` and `root.server.ts`):** One plugin declares a service contract in `contract/`, exports its typed interface from its public package entry, and provides the implementation in `root.server.ts` at `host`, `workspace`, or `session` scope. Another plugin imports only the public contract (importing a contract never activates its provider) and injects it into its own `root.server.ts` or routed contribution. Services propagate down the `host -> workspace -> session` tree and resolve at the nearest provider.
- **UI extension points (`slot/`, `fill/`, and `action/`):** One plugin exposes a named slot under `(frontend)/slot/`. Another plugin attaches UI or actions to that slot by adding a file under `(frontend)/fill/` or `(frontend)/action/` whose filename names the target slot (for example, `ApprovalBanner.session.header.web.tsx`).
- **Lifecycle hooks (`hook/`):** Plugins subscribe to lifecycle events emitted by the runtime or other plugins at explicit stages, extending behavior without modifying the source plugin.
- **Typed server contracts (`api/`, `channel/`, `method/`):** Backend routes, realtime channels, and RPC methods are exposed through public route tables (`src/types/apiRoutes.ts`), from which the builder generates typed clients for web and native frontends.
- **Automatic discovery:** Because every contribution is derived from `src/extensions/`, Po Brain indexes mounted services, slots, hooks, tools, and skills automatically so plugins and agents can inspect what is available at runtime.

## Composing and building an application

Applications are assembled declaratively from extensions rather than forked from a monolith:

1. **Select runtime layers (`presets.yaml`):** Declare your default packages and named layers in host (`~/.po/`) or workspace (`.po/`) config. Layers activate in authored order and deduplicate by package identity; workspace entries can replace or remove inherited host entries.
2. **Configure domains and profiles (`domains.yaml`, `profiles.yaml`):** Use domains to choose which skills, agents, hooks, and MCP servers a workspace exposes, and profiles to set personas and environment defaults without creating another runtime package graph.
3. **Add custom extensions:** Scaffold a new extension package, add routed modules under `src/extensions/`, and reference it as a local path or npm package in `presets.yaml`.
4. **Customize or replace the UI:** Add panels, settings, or tool renderers into existing slots with `fill/` modules, wrap or replace named regions, or ship a custom workspace `template/` for web or native independently without modifying core packages.
5. **Sync, verify, and run:** Run `po sync` to install configured packages, build local extensions, and prepare server, web, native, and MCP assets. Use `po sync --check` to check for drift, and run Po Lint to verify folder layout, export boundaries, and runtime portability.

## Related guides

- [Po Architecture](architecture.md)
- [Extension Architecture](development/extension-architecture.md)
- [Runtime, Scopes, and Configuration](development/runtime-and-scopes.md)
- [Create a Personal Po Plugin](guide/create-personal-plugin.md)
