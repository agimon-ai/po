# Po runtime configuration authoring contract

## Sources

Po loads runtime settings from two files:

1. `~/.po/config.yaml`: the host tier, shared by every workspace on this host.
2. `<repoRoot>/.po/config.yaml`: the repository tier, which wins where the merge rules let it.

The full tier order is built-in defaults < global < host < repository < session. The global tier
is the signed-in org member's portable settings, cached from the identity issuer and merged beneath
the host file (portable keys only, see `isPortableConfigKey`). The session tier is the session
journal's `po-config:session-overrides` entry, limited to the session allowlist
(`isSessionConfigKey`). `configLayersOf(keyPath)` answers which of `global`, `host`, `workspace`
and `session` may declare a key; `configScopeOf` is derived from it.

An absent file parses as `projectTrust: ask`. Runtime reads reject unknown nested keys and invalid
values. The lenient parse (`parsePoConfig(text, file, { lenient: true })`, `readPoConfigLenient`)
that `po sync` and settings views use records each problem as a `ConfigDiagnostic` with
`kind: 'unknown-key' | 'invalid-value' | 'scope'`, leaves only the offending field out, and keeps
its valid siblings; a host-only key in the repository file is dropped with a `scope` diagnostic.
`po sync` prints these as warnings and still exits 0; `po sync --doctor` and `po doctor` report
them as errors and exit 1. Parsing and merge policy live in `@agimon-ai/po-config`; packages
should not duplicate that logic.

The runtime file is separate from the three selection-axis catalogs. `presets.yaml` defines presets
and layers, `domains.yaml` defines content domains, and `profiles.yaml` defines personas.
Consult the Help skill owned by the corresponding package when editing those files.

## Runtime schema

The supported root keys are:

```yaml
projectTrust: ask

modes:
  planning:
    main:
      model: openai/gpt-5.4
      thinking: high
    subagents:
      model: openai/gpt-5.4-mini
      thinking: medium
    plansDirectory: .po/plans

editor:
  command: code

canvas:
  directory: docs/canvas

voice:
  engine: auto
  language: en
  recorder:
    binary: ffmpeg
    device: none:default
  adapters:
    openai-whisper:
      binary: whisper
      model:
        id: turbo

selection:
  preset: copilot
  domains: [default]
  profile: reviewer

prompts:
  wake.steering:
    mode: append
    template: |
      {% if hasDue %}
      Treat overdue items as urgent.
      {% endif %}
    baseVersion: 1
```

### Project trust

`projectTrust` accepts `ask`, `always`, or `never`. It is repository policy. The repository value
is authoritative, and an absent repository value defaults to `ask` rather than inheriting a
personal value.

### Workspace declarations

Declarations live in `<repoRoot>/.po/workspaces.yaml`, not personal configuration:

```yaml
workspaces:
  - name: Product
    path: .
    alias: product
    instructions: Focus on this product.
    metadata:
      team: operations
      '@example/plugin': { projectId: 'product-id' }
```

Each entry accepts only `name`, `path`, `alias`, `instructions` and `metadata`. Names are trimmed,
unique case-insensitively, at most 80 characters, begin with a letter or number, and contain only
letters, numbers, spaces, dots, dashes or underscores, without `..`. Instructions are optional
strings preserved verbatim. Aliases are optional non-empty strings, unique within the file.
`path` defaults to `.`, relative to the repository root. Admission currently accepts only paths
canonically equal to that root (including equivalent symlinks). Subfolder and cross-repository
paths fail explicitly. Multiple declarations share the root but have separate workspace ids.

Metadata is a free-form JSON object for other plugins to leverage, not a product-specific schema.
Flat keys and plugin-namespaced blocks are both valid; namespacing is conventional, not required.
Core validates JSON compatibility, but does not read `products.yaml`, validate plugin-specific
blocks, select credentials or enforce tool scope. Each consuming plugin validates and interprets
the fields it uses and decides whether they supply defaults or enforced policy. Never put
credentials in metadata.

An existing new document replaces the entire legacy list, including an empty list. Invalid or
blank new documents fail instead of falling back. When absent, the repository `config.yaml`
`workspaces` list remains readable with a notice. Its legacy entries still accept only `name`
and optional `instructions`. Personal declarations are ignored; no automatic migration writes occur.

Host code calls `readWorkspaceDeclarations({ fs, repositoryRoot, context })`, which returns
`{ declarations, source, notices }`. Node hosts load declarations at composition boundaries, not
on each plugin lookup, so a new workspace/session composition refreshes metadata without re-adding
workspaces. Metadata and aliases are not copied into `workspaces.json`. Instructions retain their
existing first-creation copy behavior. Renaming a declaration breaks its association with an
existing workspace; aliases are lookup labels, not identity keys.

#### Consuming metadata and workspace services

Plugins inject `PO_WORKSPACE_REGISTRY_CONTRACT` (`po/workspace-registry`) instead of reading the YAML themselves:

```ts
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';
import { Effect } from 'effect';

export default defineRoot(
  Effect.gen(function* () {
    const registry = yield* PO_WORKSPACE_REGISTRY_CONTRACT;
    const result = yield* Effect.promise(() => registry.resolve({ id: host.context.workspaceId }));
    if (result.status !== 'found') return undefined; // This optional integration stays inactive without a unique workspace.
    const metadata = result.workspace.metadata;
    // Validate the fields this plugin consumes before applying its defaults or policy.
    return metadata;
  }),
  { id: '@acme/po-example/session', inject: [PO_WORKSPACE_REGISTRY_CONTRACT] },
);
```

`list()` returns detached workspace records. `resolve()` accepts exactly one selector: `{ id }`,
`{ name }`, `{ path }` or `{ alias }`, and distinguishes `found`, `missing` and `ambiguous`.
Use the current workspace id for session-local integrations. Same-root siblings are ambiguous
by path; cross-file alias collisions are also ambiguous. Do not pick the first candidate.
An optional integration may stay inactive when resolution is not `found`; a required integration
must report the missing or ambiguous workspace instead of silently applying another workspace's policy.

Workspace-scoped services are separate from this registry. Their provider declares a contract
with `defineServiceContract<Shape>()(name, { scope: 'workspace', description })` and binds it through
its root's `services: [defineService(contract, effect)]` or `scope.provide(contract, service)` on `PO_SERVER_SCOPE_CONTRACT`.
Other plugins in that workspace and its descendant sessions acquire the service with `yield* contract`
after listing it in a root's `inject`, or with `scope.resolve(contract)`. A host scope
cannot see services provided below it, and sibling workspaces do not inherit one another's services.
Plugins can combine the current workspace's metadata with its injected services. The registry
itself is read-only inventory, not a cross-workspace service locator; it never returns another
workspace's scope or services.

The current edge host exposes only its admitted tenant id/root with empty metadata, since edge
admission does not yet associate a tenant id with a declaration key.

### Planning

`modes` may contain only `planning`. `planning.main` and `planning.subagents` accept an optional
non-empty `model` and a `thinking` value from `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or
`max`.

`plansDirectory` accepts an absolute path, `~`, `~/...`, or a path relative to the active repository
root. If omitted, it resolves to `~/.po/plans`. Other home aliases such as `~other/...` are rejected.
This directory is the fallback when session artifacts are unavailable; otherwise plans go in
`<artifactRoot>/plans/`.

This `modes.planning` namespace configures the planning runtime. It does not define presets from
`presets.yaml`.

### Editor

`editor` may contain only a non-empty `command`. Editor choice is personal, so the effective value
comes from the personal config.

### Canvas

`canvas.directory` is where the Artifacts rail's New canvas button saves boards: a folder relative to
the repository root (`docs/canvas`) or a session artifact folder (`artifact:canvas`). Absolute paths,
backslashes and `.` or `..` segments are rejected. Unset saves to `artifact:canvas`. It only picks
where new boards go; the rail lists every `*.canvas.json` in the repository either way. It is not
portable to other hosts.

### Voice

`voice.engine` accepts `auto`, `whisper-cpp`, `openai-whisper`, or `mlx-whisper`. `language`, recorder
binary, and recorder device are optional non-empty strings.

Adapters may be declared only for those three concrete engines. An adapter may set a binary and must
set a model containing exactly one of `path` or `id`. `whisper-cpp` accepts only a path. The OpenAI
and MLX adapters accept either form.

Autonomous capture is personal-only and belongs in `~/.po/config.yaml`:

```yaml
voice:
  autoCapture:
    model: openai/gpt-4.1-mini
    startPhrases: [hey po]
    stopPhrases: [stop speaking]
    utteranceIdleMs: 3000
    transcriptionTimeoutMs: 120000
    tts:
      engine: macos-say
      voice: Samantha
      rate: 190
```

The model must use `provider/model-id` form. Control phrases must be non-empty, bounded strings and
must remain unique after normalization. Idle time accepts 1500 through 10000 milliseconds. The
transcription timeout accepts 1000 through 120000 milliseconds and defaults to 120000 milliseconds
so cold local ASR model startup is covered. TTS currently accepts only `macos-say`, with an optional
rate from 80 through 500. Repository `voice.autoCapture` is rejected.

### Default selection

`selection` may contain a non-empty `preset`, an array of string `domains`, and a non-empty
`profile`. An empty domains array intentionally selects no content domains.

These values choose defaults only. They do not define any preset, domain, or profile.

When a repository declares `selection`, repeat every personal axis that should remain selected.
Parsed omitted keys become unset, so the effective file-loaded selection contains the repository's
declared values rather than inheriting omitted personal axes.

### Model tiers and Wake

- `models.defaultTier` (`fast`, `standard` or `strong`) is portable: global, host, workspace and
  session may each set it, highest layer winning. `models.tiers`, `models.default`, `models.pinned`
  and `models.thinking` name machine-local models, so they never come from global or a session.
- `wake` is host-only. `wake.planner.{model, thinkingLevel}` and
  `wake.evaluator.{models, model, enabled, steeringPacketEnabled, thinkingLevel, maxTurns, timeoutMs}`
  accept a tier name or `provider/model-id[:level]` for every model. Wake reads and writes them
  through `acquireConfigStore(scope, { prefix: ['wake'], defaultWriteLayer: 'host' })`; an unset
  section falls back to the legacy `po_wake_settings` row, which a config write then removes.

### Model prompt overrides

`prompts` maps dotted lowercase prompt ids (`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`, at most 32 ids
per file) to override objects:

- `mode`: `append` (default template followed by override) or `replace` (override replaces the editable
  section).
- `template`: a strict Liquid template string or a YAML list of lines, at most 64 KiB.
- `baseVersion`: optional integer version of the default prompt the override was written against.

Precedence is host `~/.po/config.yaml` over workspace `<repoRoot>/.po/config.yaml` over the built-in
default. A workspace override affects only sessions in that workspace, and removing the key resets it.

`prompts` is not merged by `mergePoConfigs`. The session service `PO_MODEL_PROMPTS_CONTRACT`
(`po/model-prompts` in `@agimon-ai/po-core/modelPrompts`), implemented and bound by the `po-config`
session root, reads the raw host and workspace layers directly. Code always appends each prompt's
locked contract after the editable text. Empty or broken overrides fall back to the built-in default
(`source: 'fallback'`). Overrides with `baseVersion < version` still apply and are reported as stale
with `staleNote`.

## Source merge rules

Merge behavior is field-specific:

- `projectTrust` comes from the repository parse result. Missing repository configuration produces
  the `ask` default.
- Workspace declarations come only from the repository `workspaces.yaml`, with the deprecated
  repository `config.yaml` key as an absence-only fallback. Personal declarations are ignored.
- `editor` comes from personal configuration. A repository editor value is not selected.
- `canvas.directory` comes from the repository when set there, otherwise from personal configuration.
- `modes.planning.main` and `modes.planning.subagents` merge their fields, with repository fields
  replacing personal fields. Repository `plansDirectory` replaces the personal value when present.
- `voice` merges with repository fields replacing personal fields. Recorder fields merge. Adapter
  binary fields merge, while a repository adapter model replaces the personal model as one value.
- `voice.autoCapture` remains the personal value. Declaring it in repository configuration is an
  error.
- If neither file declares `selection`, it remains absent. When only one file declares it, that
  mapping supplies the defaults. When the repository declares `selection`, its parsed mapping
  replaces personal values for omitted axes as well as axes it sets.
- `prompts` is not merged by `mergePoConfigs`. `PO_MODEL_PROMPTS_CONTRACT` resolves each prompt id
  from the raw layers with host winning over workspace over built-in defaults.
  Do not assume one generic deep-merge rule or copy this policy into consumers. Call `loadPoConfig`
  or use the live service snapshot.

## Hierarchical config store

`@agimon-ai/po-config/configStore` exports the store contracts (`PO_HOST_CONFIG_STORE_CONTRACT`,
`PO_WORKSPACE_CONFIG_STORE_CONTRACT`, `PO_SESSION_CONFIG_STORE_CONTRACT`, optional
`PO_GLOBAL_CONFIG_WRITER_CONTRACT`), `createConfigStoreProxy(scope)`, `acquireConfigStore(scope,
options)`, and `authorizeConfigEdit`. One contract per scope because a contract's scope must match
the mount that provides it; the proxy picks the nearest on every call. Writes announce
`PO_CONFIG_CHANGED_EVENT`; the host and workspace roots relay their layers down once, and each
session refreshes `PO_CONFIG_CONTRACT` with its overrides on top. See `help-how-to-config` for the
plugin workflow.

## Immutable config snapshot

For saved policy and approved edit previews, inject `PO_HOST_CONFIG_CONTRACT` or `PO_WORKSPACE_CONFIG_CONTRACT` from `@agimon-ai/po-config`. `read()` returns only the bound layer's path, text and parsed settings. The host's `global()` exposes portable settings separately. The workspace's `merged()` applies normal precedence and accepts an optional `{ scope: 'host' | 'workspace', text }` preview. Never use these saved views to replace an active session snapshot or use file loaders as a fallback.

Po Config binds `PO_CONFIG_CONTRACT` (`po/config`) in each session scope. Read it from a root that
lists it in `inject`, or call `scope.resolve(PO_CONFIG_CONTRACT)` at use time:

```ts
import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

export default defineRoot(
  Effect.gen(function* () {
    const snapshot = (yield* PO_CONFIG_CONTRACT).getSnapshot();
    const settings = snapshot.settings;
    const active = snapshot.harness;
    const pending = snapshot.pendingSelection;
    const requiresRelaunch = snapshot.requiresRelaunch;

    yield* Effect.addFinalizer(() => Effect.sync(disposeConsumer));
    return { settings, active, pending, requiresRelaunch };
  }),
  { id: '@acme/po-example/session', inject: [PO_CONFIG_CONTRACT] },
);
```

The full snapshot is deeply frozen:

- `settings` is the merged `config.yaml` result.
- `harness` is the active launcher and synchronized composition state.
- `pendingSelection` is the latest unacknowledged transition target, when one exists.
- `requiresRelaunch` reports whether active state still differs from pending intent.

The provider publishes a new snapshot for a replacement session. Never mutate a snapshot, keep it
at module scope, or retain it after the plugin's scope closes. Consumers that register callbacks
may close over a snapshot only when a finalizer clears that binding.

## Cross-axis transition state

Preset, domain, and profile packages own resolution and user interaction for their respective
axes. The transition coordinator serializes their requests against the current session,
configuration generation, and synchronized artifacts.

Config supplies two append-only Pi custom entry types:

- `po:config:v1` records a complete selected preset, domains list, optional profile, and
  optional composition fingerprint.
- `po:transition:v1` records an operation ID, active selection, target selection, strategy, and
  `pending`, `applied`, `aborted`, or `superseded` phase.

Active selection and pending intent are different state. A reload-capable transition stages the
target harness and appends journal entries before calling Pi reload. A launcher-owned composition
change keeps pending intent for process relaunch. A fresh session acknowledges a pending record only
when both the exact target selection and composition fingerprint are active.

Pre-application failure must not claim the target as active. Do not bypass the coordinator, mutate
`snapshot.harness`, or treat environment transport as the durable journal.

## Verification

```sh
pnpm nx test @agimon-ai/po-config
pnpm nx typecheck @agimon-ai/po-config
pnpm nx build @agimon-ai/po-config
pnpm nx test @agimon-ai/po-cli
pnpm --filter @agimon-ai/po-cli exec po --explain
```

Run a parent-session smoke test when changing contract publication, provider replacement, reload, or
process-relaunch behavior.
