# Po Design Plugin

This plugin provides Po's design guidance for Codex, Claude Code, and Po. Both native plugin manifests load the same skills. Hosts that support Markdown agents can also assign work to a dedicated designer.

## What it includes

- [`design-workflow`](skills/design-workflow/SKILL.md): deterministic stories, explicit human approval, and separate fidelity and runtime acceptance.
- [`ux-flow`](skills/ux-flow/SKILL.md): end-to-end journeys in one image, understandable choices before commitment, conditional forms, transitions, and outcomes.
- [`po-design-principles`](skills/po-design-principles/SKILL.md): Po's purpose, color roles, typography, and voice.
- [`po-mobile-design`](skills/po-mobile-design/SKILL.md): native parity, navigation, touch accessibility, and phone evidence.
- [`po-web-design`](skills/po-web-design/SKILL.md): shared web components, tokens, responsive layout, and keyboard accessibility.
- [`po-designer`](agents/po-designer.md) designs Po UI story-first and stops at human approval.

The plugin is guidance only. Rendering, component discovery, and evidence checks come from the `design` runtime layer ([`@agimon-ai/po-style-system`](../../layers/dev/po-style-system/README.md)) through the `design` code-mode namespace and its `codemode-how-to-style-system` guide.

## Install the plugin directly

Check your host's plugin CLI documentation first, then run the applicable commands from the Po repository root. The first command registers the repository's `po-examples` marketplace. The second installs `design` from that marketplace.

Codex:

```bash
codex plugin marketplace add .
codex plugin add design@po-examples
```

Claude Code:

```bash
claude plugin marketplace add ./ --scope user
claude plugin install design@po-examples --scope user
```

## Load it with Po

See [Po’s plugin and domain setup](../../docs/guide/using-po.md#configuration) for where to configure and select domains.

The repository maps the `design` domain to this plugin:

```bash
po --preset copilot --domains design --explain --no-mcp
```

This inspects the composition without starting a session or inspecting MCP servers. To use the guidance, select the `design` domain in Po's session settings. The domain does not install tooling: select the `design` runtime layer for the `design` namespace.
