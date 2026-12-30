# @agimon-ai/po-team

Discover agents, run them in the background, exchange messages, and apply model and tool policy. Requires Node.js 24 or newer and a Po server host. Run and policy contracts are alpha.

Team owns agents and runs, not Task's graph. With both selected, Team fulfills delegation requests while Task remains the source of truth for task status and dependencies.

## Enable

Define a layer in `.po/presets.yaml` and include it in a preset. Run `po sync` to prepare packages, then select the preset when starting or configuring the session. Sync does not select it for you:

```yaml
layers:
  coordination:
    packages:
      - '@agimon-ai/po-task'
      - name: '@agimon-ai/po-team'
        config:
          models:
            - model: provider/model-id
              thinking: high
          excludeTools: [ask_user_question]
preset:
  development:
    description: Tasks and delegated agents.
    layers: [coordination]
```

Task is optional. Team-only sessions can launch and manage agents directly without a stored task graph.

## Run and communicate

The `subagent` tool discovers agents, starts runs, reads status, steers and stops them. Runs return an ID immediately; completion or failure arrives later. Check status before retrying an interrupted operation so work is not launched twice.

The [Team code-mode guide](src/prompts/codemode-how-to-team/SKILL.md) explains how to inspect state before choosing a control action. In Help mode, `help-how-to-team` (`src/prompts/help-how-to-team/SKILL.md`) documents the `teamConfig` namespace for managing agent files and model defaults.

Each agent receives a unique identity such as `alan-reviewer-3`. Use the exact identity returned by discovery or status, not a guessed label. Run IDs remain valid and take precedence if a name collides. The root session owns results, membership and control messages.

`intercom` exchanges messages with native team members. `ask` returns immediately with a request ID; the reply wakes the asker later. An open ask keeps a child alive after its turn. After 180 seconds without an answer, one reminder lets it decide whether to continue, ask again or finish. A late answer can still arrive while the asker is alive. If the recipient finishes without answering, the asker is notified.

When code mode supplies `network`, use that namespace to message other sessions; intercom then reaches only the current team. Outside that namespace, session peers send persisted messages rather than using team ask/reply semantics.

Native child conversations live in the parent session's storage and resume after reopening, with completion delivered to the parent. External CLI execution is retired.

## Model, tool and trust policy

Package configuration belongs on the Team entry. Later selected entries replace `models`; `excludeTools` values combine in layer order. Agent definitions, explicit launch options, Team policy and provider availability determine the final model and tools.

Agent `tools` lists restrict operations. When the parent uses code mode, children use `discover` and foreground `exec` for permitted operations instead of duplicate direct tools. For example, `[read, grep, find, ls]` allows only those four `files` methods in the child's working directory. Without code mode the direct tools remain available. Parent restrictions, planning policy, explicit exclusions and `mainAgentOnly` filtering still apply.

Awaited `team.run` agents cannot delegate, use intercom, start background scripts or make the parent's workflow decisions. Continue a finished awaited run with `team.run({ resumeRunId, task })` under the same restrictions.

A subagent policy can also set `effects` (`read`, `session`, `write`) to cap native tools and code mode members by their declared effect, as Plan mode does. Restricted children see only namespaces that opt in with `portable: true`, `access.caller: 'any'` and a `childScope`; other members are hidden and rejected.

Treat agent definitions, inherited environments and granted MCP tools as trusted executable configuration. Tool restrictions are not operating-system isolation.

## Task integration and inspection

Task submits pending, unblocked assignments. Team resolves the agent and policy, owns execution and cancellation, and returns the terminal result to Task. The `po/delegation`, `po/background-work` and `po/subagent-policy` connections disconnect and reconnect with their provider; they do not imply shared persistence.

When code mode is loaded, `team.members()` returns native members and `team.runs()` returns tracked runs. These detached snapshots omit capability tokens and delegation prompts. Finished runs drop off ten minutes after acknowledgement; token counts remain available while retained. On hosts with live objects, the `team` namespace also carries every `subagent` action (`team.agents`, `team.start`, `team.status`, `team.steer`, `team.stop`) and the team `intercom` actions (`team.send`, `team.ask`, `team.reply`, `team.pending`), so the main agent's direct `subagent` and `intercom` tools are withdrawn. Each member calls the tool's own implementation and stays main-agent-only. Hosts without live objects keep the direct tools.

## Web and native surfaces

The package ships `poWeb` and `poNative` extensions. Both surfaces provide the Activity agents section, subagent run and catalog channels, help guides, and timeline renderers for `subagent`, `intercom`, and `start_session`. The web extension also adds agent catalog and fleet leader views, launch actions, and host/repository agent model settings.

## Development

```bash
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-team
```

Routed declarations own contributions; the session's collaboration fiber owns registration and disposal. Public exports are declared in `package.json`, not an independent runtime entry.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
