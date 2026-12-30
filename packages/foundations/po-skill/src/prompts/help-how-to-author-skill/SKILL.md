---
name: help-how-to-author-skill
description: Author and distribute Po agent skills. Use when creating a SKILL.md, adding supporting references or scripts, configuring a discovered skill source, or publishing activation-gated Help prompts from a Po package.
---

# Author Po skills

Create one focused skill per directory. Name the directory with lowercase letters, digits, and hyphens, and give it a required `SKILL.md`:

```markdown
---
name: repository-review
description: Review repository changes when the user asks for implementation-risk and regression analysis.
---

# Repository review

Put the essential workflow and non-obvious constraints here.
```

The frontmatter `name` must match the directory. Make the description specific enough for automatic routing. Keep the entrypoint concise, and put substantial conditional details in linked `references/`. Add `scripts/`, `assets/`, or `agents/` only when the skill actually uses them.

To relate a skill to another, use one of three explicit forms. Prose and backticked names are never parsed.

- Frontmatter, when the agent should read the target first or the link matters:

  ```yaml
  relations:
    - kind: requires # or references
      skill: codemode-how-to-lint
  ```

- A literal Markdown link to another skill's file, such as `[lint](<path-to-skill>/SKILL.md)` with the real relative path, recorded as `references`.
- `@skill:<name>` in the body, for example `@skill:codemode-how-to-lint`, when the skill cannot know where the other is installed. Also recorded as `references`.

To point at a code-mode namespace another plugin provides, write `@codemode:<ns>` or `@codemode:<ns>.<member>` in the body, for example `@codemode:lint.check`. Brain links the skill straight to that namespace and reports a namespace this session does not have. It is a pointer only, separate from skill relations.

The same rules apply to repository, plugin, and Po package skills: Po parses the text it already read for the session. Relations declared in code come first and the file adds to them; a `requires` hides a link to the same skill. Brain shows every relation and reports malformed frontmatter or a target this session does not have. A relation never loads the target or grants access: the agent loads it with `load_skill` (or `skills.load` in code mode) only when it needs it.

## Choose the distribution path

- For discovered plugin skills, ship `skills/<name>/SKILL.md` and configure the plugin and optional skill subset in `domains.yaml`. `po-skill` registers each loaded skill once with an any-of gate for its admitting domains. Shared `.claude/skills` follow domains that keep shared skills; repository `.po/skills` are unconditional. Do not register discovered plugin skills again from the package.
- For guidance that should appear only while Po Help is active, put it at `src/prompts/<name>/SKILL.md`, publish `src/prompts` and `llms.txt` in `package.json`, link every prompt from the package's H1-led `llms.txt`, and register it through a named server resource route.
- For repository content selected by domains, place the skill in the plugin or shared skill source configured by `domains.yaml`; do not hard-code that directory into the Skill package.
- In Help mode, write a repository skill at `.po/**/skills/<name>/SKILL.md` through `selfImprove.propose({ target: 'skill', path, content, gap, rationale, verification })`, and a prompt template at `.po/agent/prompts/**/*.md` with `target: 'prompt-template'`, instead of hand-editing. The owner approves the diff card; undo with `selfImprove.rollback`.

## Contribute a Help skill or tool from a package

On the server host, contribute a Help-gated skill through a named `src/extensions/workspaces/sessions/(backend)/resource/<name>.server.ts` route using `defineContribution`, `PO_HELP_WHEN`, and `packageResourcePath`:

```ts
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { packageResourcePath, readPackageResource } from '@agimon-ai/po-core/serverPlugin';

export default defineContribution({
  name: 'help-how-to-example',
  description: 'Configure and troubleshoot the Example package in Help mode.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: packageResourcePath(import.meta.url, 'src/prompts/help-how-to-example/SKILL.md'),
  read: () => readPackageResource(import.meta.url, 'src/prompts/help-how-to-example/SKILL.md'),
});
```

Include a clear `description` and an absolute `path` resolved with `packageResourcePath(import.meta.url, ...)`; a `read` callback alone does not make the skill discoverable in the agent prompt. Keep every link in `llms.txt` inside the published package. Keep ordinary runtime and code-mode skills under their existing conditions (or pinned without `PO_HELP_WHEN` when always active).

Package-owned Help tools use ordinary named `tool/*.server.ts` routes with `when: PO_HELP_WHEN` and runtime active checks, not documentation descriptors. The Distribution package's `diagnose_setup` route and Help's `help_status` tool show the complete server pattern. Bound diagnostics to the current session, omit secrets, and use existing approval mechanisms for repairs.

## Verification

Validate the skill frontmatter, ensure every relative reference resolves, and test the packed package rather than relying on checkout-only files. For discovered skills, cover domain swaps, shared-skill opt-outs, and duplicate source admission. Test the actual prompt and tool surface before activation, while Help is active, and after deactivation; stale calls must be rejected without removing ordinary capabilities. Use `/skills` in an interactive session to confirm the expected owner and invocation name. Do not add remote MCP exposure merely because a local Help contribution exists.
