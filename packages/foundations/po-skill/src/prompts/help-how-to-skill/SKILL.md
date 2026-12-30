---
name: help-how-to-skill
description: Use Po's skill catalog and deferred discovery. Use when browsing available skills, invoking /skill:name, understanding Help and extension-owned skill groups, or diagnosing why a skill is absent or shadowed.
---

# Use Po skills

Open the skill catalog with `/skills`. The catalog groups normal session skills, package Help skills, plugin skills, and extension-contributed directories by owner.

For agent tool calls, use `load_skill` with the exact name. With at most 20 active skills, its description lists the names and descriptions. Above 20, use `search_skills` to find skills by name or description, then load the chosen name. Search returns metadata only, not skill instructions or paths. Where code mode binds live objects, both tools are replaced by `skills.search` and `skills.load` (see `codemode-how-to-skills`), and the prompt lists only pinned guides.

Invoke a skill with `/skill:<name>`. Po expands deferred skills when the command runs, so a skill can be invoked even when its full body was not placed in the initial prompt. Help skills appear only while Help mode is active.

When a skill is missing:

1. Confirm its owning package, plugin, domain, or Help mode is active.
2. Wait for deferred discovery to finish by opening `/skills` or invoking the exact skill.
3. Check the browser diagnostics for unreadable `SKILL.md` files, invalid frontmatter, duplicate names, or unavailable Help resources.
4. If two sources use the same name, remember that normal loaded and deferred skills take precedence over Help skills.
5. After changing domains or package composition, reload or relaunch as requested so the session receives the new skill directories.
