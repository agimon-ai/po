---
name: help-how-to-team
description: 'Set up Team subagents in Help mode: create, edit or remove agent files, and choose models for every subagent or for one named agent, through the teamConfig namespace. Use when the person asks to add a subagent, change which model a subagent uses, or why an agent runs on a model.'
---

# Set up Team subagents

Help mode adds the `teamConfig` code-mode namespace. Call `discover({ namespace: 'teamConfig' })` for its types. It reads and writes two things: agent files, and the `subagents` block of `config.yaml`. Starting, steering and stopping runs stays with the `subagent` tool and the `team` namespace (`codemode-how-to-team`). To continue a finished or timed-out run, steer it instead of starting a new one.

## Where things live

| What                      | Where                                                                       | Written by                                          |
| ------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------- |
| User agent                | `~/.agents/<name>.md` (also reads the legacy Pi agent folder)               | `saveAgent({ scope: 'user' })`                      |
| Workspace agent           | Nearest `<configDir>/agents/<name>.md` in the repo (`.pi` unless rebranded) | `saveAgent({ scope: 'workspace' })`                 |
| Builtin and plugin agents | shipped with packages and domains                                           | read-only                                           |
| Host settings             | `~/.po/config.yaml`, `subagents:`                                           | `setDefaults`, `setAgentModel` with `scope: 'host'` |
| Workspace settings        | `<repo>/.po/config.yaml`, `subagents:`                                      | the same with `scope: 'workspace'`                  |
| Global settings           | the person's account on the sign-in server                                  | the person; `scope: 'global'` drafts YAML for them  |

A workspace agent shadows a user agent of the same name, which shadows a builtin. To change a builtin, save a user or workspace file with its name, or set its model with `setAgentModel`. Workspace settings win over host, and host over Global, key by key and agent by agent. The Plugins, Team page edits the same defaults.

## Which model a run gets

First match wins:

1. `model` passed to the run call (a `subagent` run request, or `team.run`).
2. `WORKFLOW_RUN_CONFIG.subagentModel`.
3. Plan mode's subagent model.
4. The effective agent model, then the agent's `fallbackModels`. `subagents.agents.<name>.model` replaces the file model rather than putting it next in the queue.
5. Team defaults: `subagents.model` followed by `subagents.fallbackModels`.
6. The parent's model on native Pi.

Thinking stays with the selected candidate. With overrides, an explicit task level wins, then applicable workflow and Plan levels, the selected model's suffix, supported agent thinking and Team thinking. Without overrides, supported agent thinking precedes the suffix. A rejected model never contributes its suffix.

Model settings (`subagents.model`, `subagents.agents.<name>.model` and Plan's `modes.planning.subagents.model`) also accept a tier name (`fast`, `standard` or `strong`). A tier expands in place to that tier's models from Model tiers, with the tier's thinking unless a thinking key is set; Settings shows these as the shared Model choice control. Otherwise use exact `provider/model` ids. Check `agents()` for `model`, `modelFrom` and `available`. The host skips unavailable candidates, but exhausting the authenticated catalog can fail with `model_unavailable`. Native Pi can refuse an unsupported workflow thinking level. Leave settings in place unless asked: another host may have different providers.

## Work in this order

1. Read: `teamConfig.agents()` and `teamConfig.settings()`. Both are read-only.
2. Tell the person what you will change and at which scope. Ask when the scope is unclear: user and host follow them everywhere, workspace only here.
3. Write once. Every write (`saveAgent`, `removeAgent`, `setDefaults`, `setAgentModel`) asks the person and runs only for the main agent; subagents and background scripts are refused. `scope: 'global'` writes nothing and asks nothing: it returns `{ applied: false, yaml, remove, where }`.
4. Report the result's `path`, and `visible` for agent files.

```ts
const [agents, settings] = await Promise.all([teamConfig.agents(), teamConfig.settings()]);
return {
  agents: agents.map(({ name, source, model, modelFrom }) => ({ name, source, model, modelFrom })),
  settings,
};
```

```ts
// One agent's model, for this repository only. null clears a key.
return teamConfig.setAgentModel({
  scope: 'workspace',
  agent: 'reviewer',
  model: 'anthropic/claude-opus-4-1',
  thinking: 'high',
});
```

## Agent files

`saveAgent` takes the whole markdown file. To edit, read it with `teamConfig.agent({ name })`, change `content`, and save it back so fields you did not touch survive. The name is lowercase letters, digits and dashes, and must match the frontmatter.

```ts
const content = `---
name: release-notes
description: Drafts release notes from merged pull requests
model: openai/gpt-5
thinking: medium
tools: read, grep, find, bash
---

You write release notes. Read the merged changes, group them by user impact, and return markdown.
`;
return teamConfig.saveAgent({ scope: 'workspace', name: 'release-notes', content });
```

- `description` is one line; the main agent picks agents by it.
- `tools` is a comma list. `mcp:<server>/<tool>` names a direct MCP tool. Omit `tools` to inherit the parent's tools.
- `visible: false` after a save means another definition still wins (a workspace file over your user file). Say so instead of saving again.
- `removeAgent` deletes only user and workspace files. `visible: true` afterwards means a builtin or plugin agent answers to the name again.

## Limits

- Settings apply to sessions started after the save; this session keeps the config it loaded. Agent files apply to the next run in this session too.
- Global settings are portable across the person's hosts, and only the person's own sign-in can write them. For a Global change, call `setDefaults` or `setAgentModel` with `scope: 'global'`, show the person `yaml` (and `remove`, keys to delete), and tell them `where`. Never write host settings as a substitute unless the person asks for host.
- Package-qualified agents (`package:` in frontmatter) are hand-authored; `saveAgent` refuses them.
- On a cloud host the same calls work; the paths are on that host's storage.
