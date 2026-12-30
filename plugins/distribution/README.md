# Po Distribution Plugin

Release and deployment guidance for Po, for Codex, Claude Code, and Po. Both native plugin manifests load the same skills.

## What it includes

- [`cloudflare`](skills/cloudflare/SKILL.md) builds, dry-runs, and deploys a standalone self-hosted Po Worker to Cloudflare.
- [`.mcp.json`](.mcp.json) adds Cloudflare's Observability MCP server for inspecting Worker logs. It signs in with OAuth on first use.

## Install the plugin directly

Check your host's plugin CLI documentation first, then run the applicable commands from the Po repository root. The first command registers the repository's `po-examples` marketplace. The second installs `distribution` from that marketplace.

Codex:

```bash
codex plugin marketplace add .
codex plugin add distribution@po-examples
```

Claude Code:

```bash
claude plugin marketplace add ./ --scope user
claude plugin install distribution@po-examples --scope user
```

## Load it with Po

See [Po’s plugin and domain setup](../../docs/guide/using-po.md#configuration) for where to configure and select domains.

The repository maps the `distribution` domain to this plugin:

```bash
po --preset copilot --domains distribution --explain --no-mcp
```

This inspects the composition without starting a session or inspecting MCP servers. Select the `distribution` domain in Po's session settings to use it.

Try `Deploy Po to Cloudflare` to preflight and publish a standalone Po Worker.

## Boundaries

Building and dry-run verification are local. Deploying to Cloudflare, changing secrets or routes, and enabling paid capabilities need explicit approval for each release or change.
