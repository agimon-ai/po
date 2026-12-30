# @agimon-ai/po-skill

The session skill catalog for [Po](https://www.npmjs.com/package/@agimon-ai/po).

Po discovers plugin skills first, shared `.claude/skills` second, and repository `.po/skills`
third. The server awaits discovery and registers each loaded skill once, merging its admitting
domains into an any-of gate. Repository skills are unconditional. Commands and MCP discovery
follow the same domain gates; MCP eligibility is tracked separately.

Pi globally deduplicates skill names. A plugin skill can therefore shadow a same-name shared
fallback even when its domain is off. Selection-aware fallback is not currently supported.

The session agent uses `load_skill` to read instructions by exact name. With at most 20 active
skills, its tool description lists their names and descriptions and `search_skills` is hidden.
Above 20, `search_skills` is available with all active names in its description, and returns
matching names and descriptions without bodies or paths. The host updates this surface as
skill activation changes. Where code mode binds live objects, the `skills` namespace replaces
both tools: `skills.search` and `skills.load` cover the active catalog and unselected domains,
and the prompt lists only pinned guides. Remote MCP clients keep their own `load_skill` and
`search_skills`.

## Contributing skills

Give each `SKILL.md` a `name` and `description` in its frontmatter. A skill from a gated plugin
requires its admitting domain for direct `load_skill` access.

Configure plugin skill directories and subsets in `domains.yaml`, use shared `.claude/skills`,
or add repository skills under `.po/skills`. Discovered skills are registered by po-skill, not
po-domain. Package-owned resources use named `resource/*.server.ts` routes with host conditions
for presets, modes, or domains. The host owns activation and attribution.

## Help guidance

While the Help mode is active, this package contributes `help-how-to-author-skill` for creating
and distributing skills and `help-how-to-skill` for browsing, invoking, and diagnosing them. Both
prompts are published under `src/prompts` and routed through this package's [`llms.txt`](./llms.txt).

## Installation

Po depends on this package and activates it as fixed host core, so a Po install already has
it. It is not selectable from `.po/presets.yaml`.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
