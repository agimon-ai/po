# Po Testing Plugin

This example plugin provides focused testing and read-only code review for Codex, Claude Code, and Po. Both native plugin manifests load the same skills. Hosts that support Markdown agents can also assign work to a dedicated tester or reviewer.

## What it includes

- [`po-testing`](skills/po-testing/SKILL.md) designs, adds, and runs tests for observable behavior.
- [`po-review`](skills/po-review/SKILL.md) reviews a change for concrete defects, regressions, missing tests, and contract violations.
- [`.mcp.json`](.mcp.json) adds Cloudflare's observability MCP server (`https://observability.mcp.cloudflare.com/mcp`) for reading Worker logs. It signs in with OAuth on first use.
- [`po-tester`](agents/po-tester.md) owns test implementation and verification evidence.
- [`po-reviewer`](agents/po-reviewer.md) performs review without editing the change.

The plugin uses the target repository's existing tools and conventions. It does not choose a model, language, framework, or test runner.

For local tests, install the target repository’s own test dependencies. Cloudflare logs separately require an authorized OAuth connection.

## Install the plugin directly

Check your host's plugin CLI documentation first, then run the applicable commands from the Po repository root. The first command registers the repository's `po-examples` marketplace. The second installs `testing` from that marketplace.

Codex:

```bash
codex plugin marketplace add .
codex plugin add testing@po-examples
```

Claude Code:

```bash
claude plugin marketplace add ./ --scope user
claude plugin install testing@po-examples --scope user
```

## Load it with Po

See [Po’s plugin and domain setup](../../docs/guide/using-po.md#configuration) for where to configure and select domains.

The repository maps the `testing` domain to this plugin:

```bash
po --preset copilot --domains testing --explain --no-mcp
```

This inspects the composition without starting a session or inspecting MCP servers. To use it, select the `testing` domain in Po's session settings.

Try `Add focused regression coverage for this bug` for test work, or `Review this diff for concrete regressions` for review.

## Editing boundaries

Testing may add or change tests, but it does not authorize production-code changes. Review is read-only. A separate user request must authorize a production fix or edits during review.
