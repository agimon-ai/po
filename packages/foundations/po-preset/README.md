# @agimon-ai/po-preset

Named presets select ordered runtime layers for a Po session. The distribution loads this package as fixed host infrastructure; it is not itself a selectable layer.

```yaml
# .po/presets.yaml
layers:
  team:
    packages: ['@agimon-ai/po-team']
  task:
    packages: ['@agimon-ai/po-task']
preset:
  minimal:
    description: Delegation and persistent tasks.
    layers: [team, task]
```

Default packages load before the selected layers. Layer order matters: it is not a set. Domains, profile, and modes are separate selection axes.

## Select a preset

`/preset` opens the picker; `/preset <name>` requests a change. The server validates the name and asks the host to change selection. Applying the package composition is the host's responsibility, so a config edit alone does not establish that new capabilities are loaded. Follow any synchronization or restart requirement the host reports.

If a preset selection is refused, open `/preset` to check the available names. If the name is
valid but packages are missing, follow the host’s sync or restart prompt before checking again.

## Code mode (`extensions` namespace)

Sessions expose the `extensions` code-mode namespace (guided by `codemode-how-to-extensions`) to inspect and toggle workspace layers declared in `presets.yaml` for the current session without editing `presets.yaml`:

- `extensions.list()`: lists declared layers, their packages, whether each layer is active in this session, and whether its builds are pinnable (`approvable`).
- `extensions.enable({ layer })`: asks the person for approval (main agent only) and loads the layer's exact current builds for this session.
- `extensions.disable({ layer })`: stops a layer that this session enabled.

## Authoring guidance

While Help is active, `help-how-to-preset` provides the [preset authoring guide](./src/prompts/help-how-to-preset/SKILL.md) and [configuration contract](./src/prompts/help-how-to-preset/references/presets-contract.md). The package publishes these through [`llms.txt`](./llms.txt).

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
