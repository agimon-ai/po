---
name: help-how-to-preset
description: Configure Po default packages, layers, extensions, hook groups, and named presets. Use when creating or editing ~/.po/presets.yaml or a repository's .po/presets.yaml, choosing a default preset, or diagnosing which behavior a preset activates.
---

# Author Po presets

Use `presets.yaml` only for runtime composition. Presets choose ordered layers, and layers choose
extension packages and hook groups. Domains configure plugin content and MCP access;
profiles configure personas and environment defaults.

## Workflow

1. Read both `~/.po/presets.yaml` and the repository's `.po/presets.yaml` when they exist.
2. Decide whether the change belongs in the personal defaults or only in the current repository.
3. Preserve unrelated definitions and authored array order.
4. Put unconditional packages in `default.packages`, reusable behavior in `layers`, and selections
   under `preset`.
5. Write new presets as mappings with a useful `description` and an ordered `layers` array.
6. Put package-owned settings under that package's `config` mapping. Do not add layer-level `config`
   or the removed `targets` field.
7. Check the result with `po --preset <name> --explain`. Use `po sync --check` when the
   change affects installed packages or the synchronized matrix.

In Help mode, change the repository's `.po/presets.yaml` through `selfImprove.propose({ target: 'presets', content, gap, rationale, verification })` instead of hand-editing it. The owner approves the diff card; undo with `selfImprove.rollback`.

Relative local paths resolve from the repository root for repository configuration and from
`~/.po` for personal configuration. A repository definition replaces a personal definition
of the same name as a whole value, so never assume nested fields merge.

Read [references/presets-contract.md](references/presets-contract.md) before editing package entries,
local extension paths, hook-only layers, inherited definitions, or tombstones.
