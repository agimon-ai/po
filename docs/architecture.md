# Po architecture

[Back to Po](../README.md)

**Po is an opinionated, fully customizable agent harness and framework: it ships with working defaults, and every extension layer, service, and UI template can be replaced or extended across local servers, edge runtimes, web, desktop, and native mobile.**

The agent runtime lives in one place (a local host or an edge deployment), and every client (web, desktop, mobile, CLI) connects to it. Capabilities are packaged as host-neutral extensions so the same feature can run on server or edge targets and render across web and native interfaces.

```text
  Clients (Web, Desktop, iOS & Android, CLI)
                    |
                    v
  Po Host (Local Server or Edge Runtime)
    - Scopes: Host -> Workspace -> Session
    - Extensions: backend capabilities + client UI
    - Po Brain: live capability map
                    |
                    v
  Models, Tools, External Services, Peer Hosts
```

## Hierarchy

Po organizes ownership into four tiers:

| Tier      | What it owns                                                                |
| --------- | --------------------------------------------------------------------------- |
| Session   | One conversation and its active capabilities, belonging to a workspace      |
| Workspace | A working root (such as a repository) and its sessions                      |
| Host      | One Po server and its admitted workspaces                                   |
| Global    | A person's portable settings and identity across hosts (held by the issuer) |

Only **host**, **workspace**, and **session** are server scopes. Global identity lives outside any single server. A session started without a chosen workspace belongs to the host's Default workspace.

Server scopes form a `host -> workspace -> session` tree. Services flow downward and resolve at the nearest provider, so sibling workspaces or sessions stay isolated from each other's services. Events travel up to ancestors or down to descendants. These scopes define dependency and cleanup boundaries, not OS-level sandboxing.

Settings cascade from defaults to granted global settings, host settings, and workspace settings. Global settings hold portable preferences only and require an explicit grant to the host. See [Security](security.md) for identity and authorization boundaries.

Multi-workspace coordination and peer discovery are separate from server scopes. An approved repository coordinator can coordinate member workspaces without waking dormant ones, and sessions can discover specialist peers through [Po Brain](brain.md) with each cross-session request authorized independently.

## Configuration

Personal defaults live in the host home directory and repository overrides live in the workspace. Home configuration loads before workspace configuration using explicit merge rules rather than an unrestricted deep merge.

Four concepts separate runtime wiring from agent guidance:

- **Presets** choose a bundle of runtime layers for a session.
- **Layers** add runtime packages (tools, services, UI) in authored order.
- **Domains** select skills, guidance, helper agents, and service access without installing new runtime packages.
- **Profiles** supply a persona and session defaults without changing the package graph.

Packages and local extensions are installed and built ahead of time so session startup reads prepared outputs rather than compiling inline. Repository declarations never admit a workspace or grant coordination authority on their own; the host owner approves them explicitly.

## Extensions

Almost every capability in Po is packaged as an extension. A single feature can colocate its backend capability alongside its web and native UI views, and the build derives host entry points from that layout.

Extensions follow three architectural boundaries:

- **Host-neutral runtime code:** Feature packages depend on injected service contracts rather than ambient OS or runtime globals, allowing the host to bind local server or edge implementations at startup.
- **Explicit public contracts:** Packages communicate through public interfaces rather than importing each other's internals. Importing a contract never activates its provider. Standard-library replacements preserve standard semantics; purpose-built Po services stay distinct contracts.
- **Host-owned infrastructure:** Persistence, multi-host membership, and cross-host routing live in dedicated core layers rather than being re-implemented inside feature packages.

Resolve `PO_FILE_WATCH_CONTRACT` from the plugin scope to watch files. Each successful call to `watch` returns a `PoFileWatchLease`. Use `await using` for a local lease or call `await lease.release()` when finished. For code that passes a context at cleanup, use `await lease.stop(context)`. File watching is separate from `PO_FS_CONTRACT`. Calling `releaseAll()` on the watch service releases only this plugin generation's subscriptions.
See [Po Framework](framework.md) for the extension contract and [Contributing](../CONTRIBUTING.md#choose-the-right-package) for package placement rules.

The host injects the `po/db` adapter. Stores use `tx.query<Model>('name')` without importing drivers. Node defaults to SQLite and can use PostgreSQL. Edge hosts load SQLite only.

## Lifecycle

Every server scope owns a managed runtime, and each mounted extension runs inside its own lifetime scope. Background tasks, watchers, and subscriptions attach to the scope that created them and clean up automatically when that extension or session stops.

Use `watchFilesScoped` in the Effect scope that owns the work. A plugin watch belongs to the generation scope. For a shared cache entry, acquire the watch with the cache's filesystem and tie cleanup to `ContextualCacheEntry.scope` so unloading one reader does not stop updates for the others. Releasing a lease stops delivery to that subscriber. The Node host shares compatible native watches and may briefly keep unused handles on macOS for reuse. Host shutdown closes them all.
Extensions observe and guard runtime events through ordered lifecycle hooks without coupling directly to other plugins. Guard hooks can block an operation before it runs, while post-event hooks observe settled state.

Running sessions keep the package builds they started with; rebuilding an extension never silently mutates active session code. Updated builds roll into host and workspace scopes at clean checkpoints (and apply to new sessions), using two-phase replacement where possible so failed updates do not take down running work.

### Late profile enrichment

Selection establishes the base identity and provider connection. Startup, selection and wake delivery do not request optional browser data. At `before_agent_start`, the profile guard checks mandatory provider readiness and workflow identity before calling `ensureEnriched`. Ordinary browser launches can also request enrichment directly, including for standalone profiles.

`@agimon-ai/po-profile` owns three registries. `followProfileEnrichmentHooks(scope, hook)` follows the local one. Duplicate IDs in a registry are rejected. A session registration shadows the same ID in its workspace or host, and a workspace registration shadows its host. Disposal restores the broader registration.

The runtime collects bounded hook results concurrently, then validates and publishes an in-memory overlay only for the still-current base and registrations. Explicit configuration wins. The first valid browser and secret bundle wins in session, workspace, host order, then by ascending `order` (default zero) and ID within each scope. The deprecated `ProfileSource.browserBinding` is the last fallback. Hook failures and timeouts do not prevent a mail-only run. Publication preserves the base generation, abort signal, provider connection and prompt composition revision.

## Customization

Built-in behavior and interfaces are replaceable defaults. Extensions can add or replace backend services, fill another package's slots, wrap or replace UI regions, or ship a custom web or native template and theme.

Region and template overrides fall back to the default view on error so core trust and connection controls stay usable.

## Design

Interfaces lead with the outcome, current work, and decision needed, with one clear primary action. Optional questions and low-priority prompts stay calm rather than using urgent alerts.

Shared semantic tokens stay paired across web and native light and dark themes:

- **Jade** signals Po's own work, selection, and success.
- **Rose** signals the person's preferences and non-urgent prompts.
- **Red** signals real failures and destructive actions.

Meaningful text meets WCAG AA contrast on every shipped theme, with visible focus, keyboard access, and proper labels. UI changes follow a story-first workflow: deterministic component stories stay colocated, never enter runtime bundles, and are verified as rendered previews before shipping.

## Type

Use **IBM Plex Sans** for UI and **JetBrains Mono** for code, paths, keys, and identifiers. Typography follows the shared semantic size and weight ramp defined by the theme package rather than arbitrary pixel values, keeping essential text at 12px or larger in sentence case. Adding a new font requires a rendered comparison and explicit approval.

## Native

Mobile clients match web capabilities while following native mobile conventions: single-column layouts, touch-first targets, native navigation and sheets, and safe-area and keyboard handling.

DOM-free state is shared across web and native, while only explicit native modules enter the mobile bundle. One native target serves iOS and Android, web and native templates are selected independently, and template failures fall back to the default view.

### Native Host API SemVer policy

Signed native plugin bundles target the host app through a dedicated `NATIVE_HOST_API_VERSION` contract, versioned independently of mobile app store versions and npm releases:

- **Patch (`x.y.Z`):** backwards-compatible fixes or internal refactors with no plugin-visible change.
- **Minor (`x.Y.0`):** additive native host capabilities, exports, or optional parameters.
- **Major (`X.0.0`):** removals, signature changes, or incompatible plugin-visible behavior changes.

See [`@agimon-ai/po-native`](../packages/clients/po-native/README.md) for the release version check.

## Related guides

- [Po development](development/README.md): detailed runtime scopes, configuration merge rules, reload policy, and extension architecture
- [Po guides](guide/README.md): day-to-day usage and creating a personal Po plugin
- [Agent Experience](agent-experience.md)
- [Po Brain](brain.md)
- [Po Framework](framework.md)
- [Platform Matrix](platforms.md)
- [Security](security.md)
