---
name: help-how-to-help
description: Set up and debug Po agents using installed package guidance and scoped, read-only diagnostics. Diagnose missing capabilities before proposing authorized repairs.
---

# Use Po Help

Use Help mode for agent setup, configuration, missing capabilities, and debugging the current session. Start from the user's expected behavior and an observed symptom. A skill describes a workflow; it does not grant the tools or permissions mentioned in it.

## Activate and inspect

Toggle Help mode through the mode menu, `SPC h e` in Po Home, `/mode help`, or `/po-help`. Activation adds Help-only guidance and diagnostics without replacing the ordinary tool set or changing other modes.

Call `help_status` to inspect the active Help skills, diagnostic tools, contributor ownership, and unavailable contributions for the current session. Report degraded contributors separately and continue with healthy contributions. Missing, shadowed, restricted, and unavailable resources are different conditions.

Select the narrowest available guidance and load it only when needed. Do not paste every package manual into the conversation. Help skills point directly to each installed package's published prompt files, and Help-only namespaces such as `selfImprove` appear only while Help mode is active on hosts that support them.

Po Brain shows the latent space: inactive modes, plugins, domains, mode-gated namespaces, and settled artifacts arrive as `PO_LATENT_CATALOG_CONTRACT` offers. `exec` and `discover` bind only what is active. To activate an offer, call its `requestVia` (`modes.enable`, `plugins.enable`, or `extensions`), which asks the person; seeing an offer grants nothing.

## Understand and build plugins

A Po plugin is a package whose files under `src/extensions/` declare what it adds. The folder sets the scope (`host`, `workspace` or `session`) and the kind (such as `contract`, `api`, `tool`, `hook`, `skill`, `slot` or `fill`). Plugins reach each other through service contracts, slots and hooks. Po Brain shows what this session actually loaded, which source files alone cannot, so start there:

1. `brain.related({ id: '@agimon-ai/po-git' })`, with a package, tool, namespace, skill or service name, gives its owner, guide and neighbours.
2. `brain.node({ id: 'plugin:@agimon-ai/po-git' })` gives what that plugin provides, consumes, declares and fills.
3. Read the wiring you care about with `brain.services()`, `brain.slots()`, `brain.lifecycle()`, `brain.operations()` or `brain.prompt()`.

Brain describes what is loaded. It does not show that a handler ran or that a slot is on screen; check logs or the UI for that.

| Task                                                 | Guide                                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------------------------- |
| Create a plugin, or check dependency injection rules | @skill:help-how-to-create-plugin                                             |
| Add an `exec` namespace or an operation hook         | @skill:help-how-to-codemode-plugin                                           |
| Add a direct tool                                    | @skill:help-how-to-tool                                                      |
| Add a database                                       | @skill:help-how-to-db-migrations                                             |
| Add Home or Workspace tiles                          | @skill:help-how-to-dashboard-extension                                       |
| Add phone UI                                         | @skill:help-how-to-native-extension                                          |
| Restyle the current template, or build one           | @skill:help-how-to-customise-template and @skill:help-how-to-create-template |

## Set up or repair an agent

Use `diagnose_setup` when contributed by the distribution. It checks saved configuration, installed packages, and web-build sync drift for the bound workspace. Its result distinguishes those checks from the applied session selection. It does not test provider authentication, network health, or the quality of an agent run. Parser error text and configuration values are omitted to protect secrets.

Follow the indicated configuration, profile, preset, or domain skill. To build a private workspace plugin without reading Po source, load `help-how-to-create-plugin`. Read both the personal and repository configuration through authorized tools before proposing changes. Explain source precedence and preserve unrelated settings. A saved change may require a separate authorized reload or selection transition before it affects the session.

Configuration edits, package installation, model changes, authentication, permissions, and restarts require the existing approval and execution mechanisms. Present the intended change and verification first. Do not enable a domain, plugin, MCP server, shell, or network permission merely because a diagnostic would be easier with it.

Route session and host setup edits through their owner instead of hand-editing files. The table covers the supported setup targets and paths below, not all source files in a development checkout:

| Change                                                                                                                             | Route                 |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Profiles and memory                                                                                                                | `profileAdmin`        |
| Plan modes                                                                                                                         | `planAdmin`           |
| Goal templates                                                                                                                     | `goalAdmin`           |
| Subagent files and models                                                                                                          | `teamConfig`          |
| Template sets                                                                                                                      | `scaffoldAuthor`      |
| Config, domains, presets, lint rules, review rules, MCP config, model guidance (`AGENTS.md`/`CLAUDE.md`), skills, prompt templates | `selfImprove.propose` |

`selfImprove.propose` targets are `config` (`.po/config.yaml`), `domains` (`.po/domains.yaml`), `presets` (`.po/presets.yaml`), `lint-rules` (`.po/lint/**`), `review-rules` (`.po/review/**`), `mcp-config` (`.mcp.json` or `.po/**/.mcp.json`), `model-guidance` (`AGENTS.md` or `CLAUDE.md`), `skill` (`.po/**/skills/<name>/SKILL.md`), and `prompt-template` (`.po/agent/prompts/**/*.md`). Each proposal is ownerOnly: the owner approves a card that shows the diff. Undo with `selfImprove.rollback({ proposalId })` and record the result with `selfImprove.recordOutcome({ proposalId, verdict, evidence })`. An applied proposal queues a session refresh only, never a host reload.

### Repository plugin and package development

When the person explicitly asks to develop or edit repository-owned plugins or packages, edit their source with the normal file tools and follow repository instructions, lint and tests. This includes plugin skills such as `plugins/<plugin>/skills/<name>/SKILL.md`, their references and scripts, and package-owned Help prompts under `src/prompts/`. These source files are not `selfImprove.propose` setup targets. Do not route them through that tool merely because they contain guidance, or require a maintainer handoff solely because their path is outside its allowlist. Load @skill:help-how-to-author-skill for skill authoring.

This distinction does not permit bypassing a denied write or editing installed host packages without authorization. Preserve runtime hooks and approval gates. If a write is denied, diagnose that exact operation; an unsupported proposal path is not evidence of a file-hook denial. Source edits do not by themselves prove live activation. Use @skill:codemode-how-to-self-improve for any separately authorized sync or reload.

## Debug an agent or a missing capability

For agent failures or token cost, read `help-how-to-log`: it starts from `logsink.metrics({ groupBy: 'session' })` for the current session over one day. Empty or unavailable telemetry is not evidence of a healthy run. Token sample coverage is not event-capture completeness.

For a missing tool or skill, inspect its owner, selected domains and modes, discovery status, collisions, and restrictions. Use the available package guidance for MCP, skills, runners, and other features. If the relevant capability is absent, report what is missing and what an operator must check. Do not invent its cause or claim a command ran because its source exists.

Separate observed evidence from hypotheses. After an authorized repair, reproduce the original symptom, inspect the resulting capability or diagnostic state, and report the verified outcome and remaining limitations.

Plugins automatically receive their own mapped storage from an admitted source. Check source identity and Environment and Vault bindings, not a build fingerprint. Never grant another plugin access without owner approval.

## Leave Help

Deactivate Help mode when support guidance is no longer needed. Help-only skills, namespaces, and tools are withdrawn from future discovery and calls. Ordinary capabilities remain subject to their existing restrictions. Cancellation stops supported in-flight Help work but cannot undo completed effects. Previously read guidance and results can remain in conversation history.

Help is a local agent capability. Its activation does not expose these diagnostics to remote MCP clients or widen a remote client's grant.
