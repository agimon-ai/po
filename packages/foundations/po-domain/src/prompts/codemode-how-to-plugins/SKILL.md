---
name: codemode-how-to-plugins
description: 'Search the plugin catalog for skills, MCP servers and hooks the session has not selected, and turn one on for this session with the person approving, through the plugins namespace. Use when a task needs a capability no active plugin offers.'
---

# Find and turn on a plugin the session has not selected

The person selects domains to keep the session lean, so capabilities they own may sit in plugins this session has not loaded. Find them with `plugins.search` before telling the person a task cannot be done, and turn one on with `plugins.enable` instead of asking them to switch domains.

## Search

- `plugins.search({ query })` matches plugin names, descriptions and skill names, and returns at most 50. Search by the capability you need, such as `figma` or `release`.
- `active: true` means the plugin loads in this session now. `enabled: false` means the person turned it off or no domain lists it.
- `domains` lists the domains that include the plugin. An empty list with `enabled: true` is a standalone plugin, already active everywhere.
- `missing: true` is a remote plugin Po has not downloaded yet, so its skills and servers are unknown.
- To only read a skill, use `skills.load` (see `codemode-how-to-skills`); that needs no approval.

## Turn on

- `plugins.enable({ name })` asks the person, then turns that plugin's skills and MCP servers on for this session only. Its domain stays unselected, other plugins in that domain stay off, and `domains.yaml` does not change.
- The call returns a pending approval, not a result. Stop and wait: the outcome arrives as a message after the person answers, and the approved call runs once by itself. Never call it again while it is pending.
- Ask for the plugin the task needs, and say why in your reply. One plugin per request keeps the approval easy to judge.
- Only the main agent can turn a plugin on. A plugin the person turned off, or that no domain lists, is refused; tell the person rather than working around it.
- An already active plugin returns at once without asking.
- After approval the new skills appear in the skill list and the MCP tools on the next request. Plugin hooks never run, and agents or code-mode scripts a plugin ships are not loaded this way.
- `plugins.disable({ name })` turns it off again, with no approval. Do it when the task that needed it is done.
