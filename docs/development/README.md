# Po development

[Back to Po architecture](../architecture.md)

These documents explain how Po works internally and how extensions are structured. Read [Po architecture](../architecture.md) first for the high-level system model.

## Contents

- [Runtime, scopes, and configuration](runtime-and-scopes.md): server scope trees, configuration files and merge rules, `po sync`, reload policy, lifecycle hooks, multi-workspace coordination, and peer discovery.
- [Extension architecture](extension-architecture.md): package folder layout, build-derived entry points, declarative routed definitions, host-neutral Effect services, UI customization, and code-mode plugins.

## Related docs

- [Po Framework](../framework.md): package layers, licensing boundaries, and end-to-end composition traces.
- [Po Brain](../brain.md): read-only capability graph across backend, web, native, prompts, skills, and peers.
- [Create a personal Po plugin](../guide/create-personal-plugin.md): step-by-step guide to scaffolding and enabling a private plugin in your workspace.
- [Contributing](../../CONTRIBUTING.md): repository setup, package placement rules, and verification commands.
