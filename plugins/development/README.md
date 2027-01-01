# Po Development Plugin

This example plugin provides portable implementation guidance for Codex, Claude Code, and Po. Both native plugin manifests load the same skills instead of maintaining host-specific prompt copies.

## What it includes

- [`po-development`](skills/po-development/SKILL.md) scopes a requested code change, implements the smallest coherent solution, and verifies it with the target repository's own checks.
- [`po-performance`](skills/po-performance/SKILL.md) guides Po runtime profiling, service ownership and on-demand execution across many sessions.
- [`style-system`](skills/style-system/SKILL.md) renders a Po web component in a real browser and checks it against the design tokens, for changes where appearance is the question.
- Agents, on hosts that support Markdown agents (Po loads them; the native manifests expose skills only):
  - [`po-scout`](agents/po-scout.md) maps where a behavior lives, read-only.
  - [`po-planner`](agents/po-planner.md) turns a request into an ordered plan with acceptance checks, read-only.
  - [`po-developer`](agents/po-developer.md) implements and verifies a scoped change.
  - [`po-debugger`](agents/po-debugger.md) reproduces a failure and fixes its root cause.
- `.codex-plugin/plugin.json` and `.claude-plugin/plugin.json` expose the shared `skills/` directory to their respective hosts.

The `po-development` skill does not choose a model, framework, package manager, or test runner. It reads and follows the target repository's instructions and existing conventions. The `style-system` skill is specific to this repository's web component library and its token contract.

## Install the plugin directly

Check your host's plugin CLI documentation first, then run the applicable commands from the Po repository root. The first command registers the repository's `po-examples` marketplace. The second installs `development` from that marketplace.

Codex:

```bash
codex plugin marketplace add .
codex plugin add development@po-examples
```

Claude Code:

```bash
claude plugin marketplace add ./ --scope user
claude plugin install development@po-examples --scope user
```

## Load it with Po

See [Po’s plugin and domain setup](../../docs/guide/using-po.md#configuration) for where to configure and select domains.

The repository maps the `development` domain to this plugin:

```bash
po --preset copilot --domains development --explain --no-mcp
```

This inspects the composition without starting a session or inspecting MCP servers. To use it, select the `development` domain in Po's session settings.

Try: `Implement the smallest safe version of this feature and verify it.`

## Operational boundaries

The workflow preserves unrelated worktree changes and avoids new dependencies or abstractions unless the task requires them. It does not create a branch, commit, release, or pull request unless the user explicitly requests that action.
