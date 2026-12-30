# @agimon-ai/po-help

Activation-gated package guidance and read-only diagnostics for Po agent setup and debugging.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

> **Alpha:** Help contribution contracts may change between releases.

## Requirements and installation

Requires Node.js 24 or newer. The Pi environment peer is optional; if installed, use the version declared in [package.json](package.json). The distribution selects Help through `default.packages` in `presets.yaml`; it remains configurable rather than fixed host infrastructure.

## Activate and diagnose

Use the mode menu or `/mode help`. `/po-help` toggles Help; on a first session started with Help enabled, it turns Help off. Help is additive: unrelated tools, skills, and modes retain their existing activation and permission rules.

The mode detail reports applied skills and diagnostics, distinguishing pending discovery and degraded contributors from usable contributions.

| Capability       | Owner        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `help_status`    | Help         | Applied Help skills/tools, owners, availability, and bounded diagnostic codes.                                                                                                                                                                                                                                                                                                                                                                        |
| `diagnose_setup` | Distribution | Saved configuration, installed packages, and sync drift for the current workspace.                                                                                                                                                                                                                                                                                                                                                                    |
| `selfImprove`    | Help         | Code-mode namespace (main agent only, reload-capable hosts) to atomically reload built packages (`reload`, two-phase, never runs `po sync`), stage new builds (`sync`, never touches live sessions), read live versus synced revisions (`status`), refresh `preset`/`domains`/`profile` config from disk (`refresh`), check queued operation status (`operation`), and inspect package failures, probation rollbacks and failed restarts (`plugins`). |

Call `selfImprove.status` to see what changed, then `selfImprove.reload` once for a configured plugin. Reload applies what was last synced and swaps only changed packages, two-phase, so other sessions keep working; when sources drifted it says you might need to run `selfImprove.sync()`. `selfImprove.sync` runs one `po sync` and stages builds for new sessions; when it staged changes it says you might need to run `selfImprove.reload(...)`. Install missing development dependencies first. If automatic sync is disabled, run `po sync` manually. Restart Po for server runtime changes. A host-scope `reload` or `sync` needs `expectedRevisions` (exactly the changed packages from `status({ scope: 'host' })`) and the host owner's approval; `confirm` grants nothing.

Optional owners contribute only when present in the composition. The entry skill `help-how-to-help` routes to configuration, profile, mode, domain, skill, and debugging guidance rather than loading every document eagerly. Deactivating Help withdraws it from future discovery.

Diagnostics do not install packages, change configuration, authenticate servers, clear logs, or restart processes. Existing approval and permission boundaries apply to repairs. Empty or unavailable telemetry is not proof of health.

Deactivation withdraws Help-only capabilities and rejects stale references. It cancels supported in-flight work, but cannot undo completed effects or remove earlier guidance from conversation history.

## Brain lifecycle map

In a web session, open **Help → Brain → Lifecycle** to see applied events, their hooks and the plugins that own them. Select a hook for registration order, conditions, completed calls, errors and timing. Use **Refresh** to read current counts. Brain does not poll, keep history or show hook inputs and outputs. Unsupported runtimes and sessions applying changes report unavailable rather than an empty inventory. The map and its **Prompt map** entry in Context need neither Help mode nor an exit from Plan mode.

In any session, including Plan mode, `brain.graph({ kind: 'lifecycle' })` shows the same hook graph. `brain.lifecycle()` is the raw snapshot, which also lists activities and coverage gaps. Brain is read-only, so its namespace and guide are offered without Help mode.

## Package-owned contributions

Use named routes under `src/extensions/workspaces/sessions/(backend)/resource/` and `tool/`. Root files own shared state and lifecycle. Do not create a second tool registry inside Help or add executable callbacks to the documentation descriptor.

### Human starter guides

The session `help.guides` typed data slot supplies human-readable starter guides on web and native. The Help tab remains available while Help mode is off, and enabling Help changes agent guidance and tools without selecting the tab. Po packages contribute README-grounded guides to this slot. These are independent of Help-only agent skills and diagnostic tools; contributing guidance does not activate a mode or grant permissions.

Contribute a shared plain-data module under the owning fill's `_lib/`, then thin `fill/<Label>.help.guides.web.ts` and `.native.ts` routes using each platform's `defineFill`. Set `slot: 'help.guides'`, a stable fill `id`, deterministic `order`, and `data`. No dependency on the optional Help package is needed: locally check the structural data with `satisfies`. Builds regenerate routed entries; never edit generated entries by hand.

The v1 data shape is `{ version: 1, label, guides }`. Each guide has a stable `id`, `question`, plain-text `answer`, and optional `keywords` and numeric `order`. Labels and IDs are at most 80 characters, questions 240, answers 4,000, with at most 64 guides and 16 keywords of at most 64 characters each. Keep IDs unique within a set and all text nonempty. Invalid sets are rejected as a whole. Answers do not render Markdown or executable callbacks.

Set the optional `category` to `start`, `work`, `files`, `tools`, `build`, `customise`, or `access` to group your guides when browsing; uncategorised guides appear under More when shown alongside other categories, and search results stay flat.

Keep wording grounded in the owning README and preserve approved question, answer, keyword, and ordering changes in contract tests. Runtime modules must never import story fixtures. The approved fixtures are test and story evidence only.

### Skills

For the server, declare a normal skill resource with `HELP_WHEN`, a useful description, and `path: packageResourcePath(import.meta.url, 'src/prompts/<name>/SKILL.md')`. Its reader returns the same file. Validate required content and report unavailable resources rather than registering empty successful guidance. Keep package documents lazy; eager context is only for small live activation instructions.

Publish `llms.txt` and `src/prompts` in the package files allowlist. Relative links must remain inside the published package. Normal runtime skills retain their ordinary activation rules; content-only domain plugin schemas are not changed by this feature.

### Tools

```ts
import { PO_HELP_WHEN as HELP_WHEN } from '@agimon-ai/po-core/help';
```

Contributor packages import the shared contract from Core, not the optional Help package, so the distribution does not acquire an unconditional mode dependency.

A server tool uses `when: HELP_WHEN`, remains owned by its normal server plugin, and checks the active host and Help selection at execution boundaries. Domain conditions can be combined with Help when both are required. Help does not bypass other restrictions.

The Distribution package's `diagnose_setup` route is a first-party example. Provider replacement, late arrival, withdrawal, cancellation, and package shutdown must preserve owner cleanup. Adding Help never grants filesystem, shell, network, or remote MCP access.

## Status data

The Help service binds the skill consumer's accepted inventory instead of assuming every resolved descriptor reaches the model. Server status reads the host's applied capability metadata. Neither status API exposes executable declarations, credentials, raw logs, or skill bodies.

## Verification

```bash
pnpm nx run @agimon-ai/po-help:test
pnpm nx run @agimon-ai/po-help:typecheck
pnpm nx run @agimon-ai/po-help:lint
```

Tests cover contribution withdrawal and rollback, the real headless prompt and tool surface, explicit skill reading, deactivation, and remote MCP exclusion. Packed-install checks must also verify resource paths outside the checkout before release.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
