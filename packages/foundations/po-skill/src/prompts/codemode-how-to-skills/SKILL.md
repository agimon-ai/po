---
name: codemode-how-to-skills
description: 'Search and load any skill by name through the skills namespace: the listed ones, the rest of the active catalog, and skills of unselected domains. Use before a task that a skill may cover.'
---

# Find and read skills

In code mode `skills.search` and `skills.load` replace the `search_skills` and `load_skill` tools. The prompt lists only pinned guides, so search for the rest. The person picks domains to keep the prompt small; search also reaches skills of domains they did not select, without asking them to switch.

- Load a listed skill with `skills.load({ name })` when its description matches the task.
- `skills.search({ query })` returns active skills first, then skills of domains in `domains.yaml` that this session has not selected. `active: false` marks the second kind. Use short, specific words; omit `query` only when you need the whole list.
- `skills.load({ name })` takes an exact name from search and returns the full SKILL.md text. Never pass a path.
- Reading a skill enables nothing. Its instructions may name tools, MCP servers or agents its plugin provides; those stay unavailable until the plugin is active. When the task needs them, ask to turn the plugin on with `plugins.enable` (see `codemode-how-to-plugins`) rather than improvising a substitute.
- Relative links in a loaded skill resolve against that skill's own folder. Read them with the file tools when you need them.
- Skills of plugins the person disabled never appear. Do not try to work around that.
