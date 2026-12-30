# Using Po

[Back to Po guides](README.md)

Once Po is installed (see [Install and launch](../../README.md#install-and-launch)), this guide covers provider setup, workspaces, configuration, approvals, automation, and troubleshooting in daily use.

## Providers and model tiers

Open the URL printed by `po`:

1. **Connect a provider:** Sign in or add an API key during onboarding, or later under **Settings > Providers**.
2. **Set defaults:** Under **Settings > Providers**, choose your default thinking effort and pin the models you want at the top of model pickers.
3. **Configure model tiers:** Under **Settings > Providers > Models**, assign models to tiers (`fast`, `standard`, `strong`) and choose which tier new sessions start on. New sessions pick the first signed-in model in that tier and fall back to `models.default` if none is available.

These settings live per host in `~/.po/config.yaml` (replace the example model IDs with models your provider offers):

```yaml
models:
  defaultTier: strong
  default: anthropic/claude-opus-5
  thinking: medium
  pinned: [anthropic/claude-opus-5, openai-codex/gpt-5.6-sol]
  tiers:
    strong:
      models: [anthropic/claude-opus-5, openai-codex/gpt-5.6-sol:high]
providers:
  packages: [npm:some-provider-package]
```

To add a provider shipped as a Pi package (such as Vertex or Bedrock), run `po install-pi <source>` (where `<source>` is `npm:<package>`, `git:<host>/<repo>`, or a local path) and restart Po. See [Providers](../../packages/cli/po-cli/README.md#providers).

## Workspaces and sessions

A **workspace** is a folder or repository admitted by your Po host. A **session** is one conversation running inside a workspace.

- Running `po` inside a repository registers that folder as a workspace (when `po sync` runs) and opens the web console.
- To run setup steps separately, use `po init` to create missing files in `~/.po` and `po sync` to install configured packages and register the current repository. Set `PO_AUTO_SYNC=0` to disable background sync.
- Sessions started without choosing a workspace belong to the host's Default workspace.
- Keep unrelated projects in separate workspaces so each repository can carry its own `.po/` configuration and extension layers.

## Modes and on-demand capabilities

Po keeps the active toolset focused in each session instead of loading every capability up front:

- **Help mode:** Turn on Help mode (from the session Modes menu or `/mode help`) when you want the assistant to inspect your setup, explain what is installed, or propose changes to plugins, prompts, or model tiers. New onboarding starts with Help mode on in the home coordinator.
- **Plan mode:** Draft and review a structured plan before editing files or running side-effecting actions.
- **Goal mode:** Track multi-step objectives across turns ([po-goal](../../packages/modes/po-goal/README.md)).

When a task needs a skill, plugin, or workspace extension layer that is not active yet, the assistant reads the runtime capability map ([Po Brain](../brain.md)) to find what is available and asks for your approval to turn it on for the session.

## Configuration

Five controls shape a session:

- **Plugins** provide capabilities. Use the Plugins page to select what a host or workspace needs.
- **Presets** select which package layers a session loads.
- **Modes** activate temporary behavior within that preset: Help, Plan, Goal, Voice, and Computer use.
- **Domains** select skills, helper agents, hooks, and MCP access from configured plugins.
- **Profiles** set an optional persona and environment defaults.

Your personal defaults live in `~/.po/`, and project-specific overrides live in `<repo>/.po/`. Both directories use the same four files:

- `config.yaml`: default model tier, pinned models, thinking effort, provider packages, and server reload settings.
- `presets.yaml`: default runtime packages, named extension layers, and presets that bundle layers together.
- `domains.yaml`: selected skills, helper agents, hooks, and MCP server access.
- `profiles.yaml`: personas and session defaults.

A repository can also declare named workspaces in `<repo>/.po/workspaces.yaml`. Home configuration loads first, and workspace configuration overrides it with explicit merge rules (for example, naming a layer in `<repo>/.po/presets.yaml` replaces the home layer with the same name, and setting it to `null` removes it). After changing packages or local extensions, run `po sync` in the workspace so Po installs and builds them ahead of time. See [Runtime, scopes, and configuration](../development/runtime-and-scopes.md).

## Approvals and remote access

Tools that need your approval show a card and wait for your answer, even if you go offline or Po restarts. Silence or timeouts never grant approval, and not every tool asks first; see [security boundaries](../security.md#executable-inputs) for what runs under host privileges.

- **Exact binding:** An approval applies only to the exact action and evidence you reviewed. If the inputs, target, or package build change before execution, Po asks for a fresh decision.
- **Phone and desktop review:** Read [remote access](../security.md#remote-access) and pair the native iOS or Android app to review pending requests, leave feedback, and approve or reject them away from your desk. Pending approval cards on the host remain the authoritative record; verify the host, workspace, and exact action before approving.

## Automation

- **Tasks:** For multi-step requests, Po tracks steps in a saved task list that survives context compaction and can hand individual tasks to background subagents.
- **Calendar:** Use [Calendar](../../layers/automation/po-calendar/README.md) for one-off, interval, or cron runs assigned to a session. Calendar requires its package in the home default preset and a running server to dispatch scheduled runs. Review workspace permissions and external effects before scheduling, and cancel saved events explicitly when they are no longer needed.
- **Workflow:** Use [Workflow](../../layers/automation/po-workflow/README.md) for multi-step runs with artifacts and dependencies.

## Diagnosis and recovery

Check `po --help` and `po sync --help` for the commands and options your installation supports. Record installed versions with `po version --json` before troubleshooting.

From your workspace, run:

```bash
po doctor
po sync --check
```

A healthy setup reports `no problems found` and `po sync is up to date`. If packages or builds are missing, run `po sync` and retry. To inspect a preset without starting a session or MCP servers:

```bash
po --preset copilot --no-domains --no-mcp --explain
```

When a tool fails or a session behaves unexpectedly, Po records failures, traces, and token usage in its local log store so you or the assistant can inspect what failed without digging through terminal scrollback.

- **Unavailable model:** Open **Settings > Providers**, confirm the provider shows **Connected**, and pick an offered model in the session model picker. Changing the default in Settings applies to new sessions.
- **Upgrades and backups:** Do not delete `~/.po` to fix an issue: it holds your settings, session history, trust state, and schedules. Back up `~/.po` (including its `calendar` directory) before upgrading, and restart clients and server together after an upgrade.

## Next steps

- [Create a personal Po plugin](create-personal-plugin.md)
- [Runtime, scopes, and configuration](../development/runtime-and-scopes.md)
- [Security](../security.md)
