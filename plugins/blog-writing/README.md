# Po Blog Writing Plugin

This example plugin takes a blog post from research through editorial review. It works with Codex, Claude Code, and Po without choosing a model, CMS, publication platform, brand voice, or content directory.

## What it includes

- [`blog-research`](skills/blog-research/SKILL.md) creates a research brief and numbered source list. It separates verified facts, inferences, disputed claims, and open questions.
- [`blog-outline`](skills/blog-outline/SKILL.md) turns approved research into a source-aware outline. It does not draft the post.
- [`blog-draft`](skills/blog-draft/SKILL.md) writes a sourced, review-ready draft from the approved outline. It does not publish or update a CMS.
- [`blog-review`](skills/blog-review/SKILL.md) fact-checks and edits the draft, then returns a revision and publication-readiness checklist.

Hosts that support Markdown agents can assign those stages to [`blog-researcher`](agents/blog-researcher.md), [`blog-writer`](agents/blog-writer.md), and [`blog-editor`](agents/blog-editor.md).

## Install the plugin directly

Check your host's plugin CLI documentation first, then run the applicable commands from the Po repository root. The first command registers the repository's `po-examples` marketplace. The second installs `blog-writing` from that marketplace.

Codex:

```bash
codex plugin marketplace add .
codex plugin add blog-writing@po-examples
```

Claude Code:

```bash
claude plugin marketplace add ./ --scope user
claude plugin install blog-writing@po-examples --scope user
```

## Load it with Po

See [Po’s plugin and domain setup](../../docs/guide/using-po.md#configuration) for where to configure and select domains.

The repository maps the `blog` domain to this plugin:

```bash
po --preset copilot --domains blog --explain --no-mcp
```

This inspects the composition without starting a session or inspecting MCP servers. To use it, select the `blog` domain in Po's session settings.

Try: `Research and draft a practical post about this topic for this audience.`

## Output boundaries

The workflow does not publish or write to a CMS. It keeps unsupported claims marked instead of turning them into facts. When `WORKFLOW_RUN_DIR` is set, each skill writes only to its declared artifacts inside that directory. Otherwise, it uses the destination requested by the user.
