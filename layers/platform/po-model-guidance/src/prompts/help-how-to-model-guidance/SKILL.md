---
name: help-how-to-model-guidance
description: 'Use @agimon-ai/po-model-guidance: per-model system prompt guidance, layered across host and repository scope'
---

# Use Model Guidance

Read the package [README](../../../README.md) for its exact installation, configuration, and behavior.

## Guidance

Importing the package as a bare entry in `presets.yaml` activates its built-in
`default` preset, including the package guidance for `gpt-6-astra`.

Override or add guidance for a model id in either scope:

- Host, applying to every repository: `~/.po/model-guidance.yaml`
- Repository, applying to one project: `<repository>/.po/model-guidance.yaml`

```yaml
modelGuidance:
  claude-opus-5: |
    Keep the task focused. Never go off rails.
```

Model ids match exactly. Use the id shown by `/model`, not a family or a
marketing name. A model with no custom entry uses its built-in preset entry when
one exists; otherwise it gets no guidance.

The built-in preset applies first. Host guidance overrides it per model id,
then repository guidance overrides host guidance per model id.

Guidance is read per turn, so an edit takes effect on the next message with no
restart.
