# Po `presets.yaml` authoring contract

## Purpose and sources

`presets.yaml` controls the behavior axis of a Po session:

- `default.packages` is the unconditional package baseline.
- `layers` are reusable ordered bundles of extensions, packages, and hook groups.
- `preset` maps a session preset to an ordered list of layer names.
- `defaultPreset` selects the starting preset when no flag or inherited environment value wins.

Po reads `~/.po/presets.yaml` first and `<repoRoot>/.po/presets.yaml` second. Either file may
stand alone. A missing or empty file contributes nothing.

Named `layers` and `preset` entries merge by name. A repository entry replaces the complete
personal entry with the same name. Setting an inherited layer or preset to `null` removes it. The
top-level `default` block is also replaced as a whole when the repository declares it. An omitted
repository `default` keeps the personal definition. `defaultPreset` uses the last declared value.

Relative paths retain the source that declared them:

- Personal paths resolve from `~/.po`.
- Repository paths resolve from the repository root, not from `<repoRoot>/.po`.

## Supported shape

```yaml
# Optional package baseline loaded before every selected named layer.
default:
  packages:
    - '@agimon-ai/po-help'
    - name: '@scope/optional-extension'
      optional: true
      config:
        policy: concise

layers:
  local-review:
    extensions:
      - './extensions/review.ts'
    packages:
      - '@scope/review-extension'
    hookGroups: [repository]
  team:
    packages:
      - name: '@agimon-ai/po-team'
        config:
          models:
            - model: provider/model-id
              thinking: high

defaultPreset: copilot
preset:
  minimal:
    description: Small sessions with delegation only.
    layers: [team]
  copilot:
    description: General coding with delegation and local review policy.
    layers: [team, local-review]
```

Treat the `default` example as a shape, not as the current distribution package list. Preserve the
baseline emitted by `po init` unless the user explicitly wants to replace it. If neither source
declares `default`, Po adds no fallback feature package set. `default.packages: []` deliberately
selects an empty baseline. Fixed core packages remain active independently.

### `default`

`default` accepts exactly one field, `packages`, and `packages` must be an array. It does not accept
`extensions` or `hookGroups`. Its packages activate before packages from selected named layers.

### `layers`

Each layer is a mapping with these supported fields:

- `extensions`: an array of non-empty strings. A bare name selects a Po built-in extension.
  A `./` or `../` path, or an absolute path, selects a Pi-compatible script or extension directory.
- `packages`: an array of package strings or package mappings. A normal npm package activates its
  ordered `package.json` `pi.extensions` entries. An exported subpath can select one adapter.
  Path-like packages are supported for local unpublished Pi packages.
- `hookGroups`: a legacy array of hook group IDs. It still parses but has no runtime effect.

A package mapping accepts only:

- `name`: required non-empty package specifier or local path.
- `optional`: optional boolean. A missing optional package is skipped and is not installed.
- `config`: optional mapping owned and interpreted by that package. Its contents stay opaque to the
  preset parser.

Required npm packages missing from the active baseline or selected layers can be installed during
launch. `po sync` considers required packages from the baseline and every declared layer.
Optional packages and local paths are not installed automatically.

Package configuration belongs inside its package mapping. Layer-level `config` is rejected because
there is no unambiguous owner. The removed `targets` field is also rejected. Select a layer by naming
it from the appropriate presets.

### `preset` and `defaultPreset`

New presets use this mapping form:

```yaml
preset:
  review:
    description: Focused review with repository policy and Team delegation.
    layers: [team, local-review]
```

`description` must be a non-empty string and `layers` must be an array of non-empty layer names.
Every referenced layer must survive source merging. Layer order and repeated entries are preserved.
The array-only compatibility form, such as `review: [team, local-review]`, is accepted and receives a
generated description, but new configuration should use the mapping form.

When `defaultPreset` is explicitly configured, it must name a surviving preset. If no source
declares it, Po uses the compatible `copilot` fallback. Declare an explicit default when the
available presets do not include `copilot`.

## Safe changes

- Add a package to an existing layer when it should follow that layer's activation and ownership.
- Add a new layer when the behavior should be reusable across multiple presets or independently
  ordered.
- Add a new preset by composing existing layers, then add new layers only for missing behavior.
- Use a repository replacement when a shared personal definition is unsuitable for one repository.
- Use `null` only to remove an inherited named layer or named preset. Do not use it as a package entry
  or as a partial-field deletion mechanism.
- Keep local paths within trusted, reviewable locations and confirm they resolve from the declaring
  source's base directory.

## Verification

Run a read-only resolution before launching:

```sh
po --preset review --explain
```

Confirm the reported preset, ordered layers, hook groups, and resulting resources. If packages
or synchronized composition changed, check drift and missing packages without updating artifacts:

```sh
po sync --check
```

Run `po sync` only when the user intends to install packages or refresh synchronized artifacts.
For repository changes to the parser or templates themselves, run the affected Po Config and
Po lint, typecheck, build, and test targets.
