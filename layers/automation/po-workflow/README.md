# @agimon-ai/po-workflow

Discover, launch, monitor, control, and recover asynchronous Po workflows.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

This package owns the workflow engine. Runs execute inside the Po host; there is no standalone CLI.
Workflow files describe job dependencies and host-executed steps, while Po provides session-scoped tools.

> **Alpha:** workflow and recovery contracts may change between releases.

## Requirements

- Node.js 24 or newer

## Install

The seeded `presets.yaml` selects the `workflow` layer in `minimal`, `copilot` and `examples`.
If you use a custom preset, append `workflow` to its existing `layers`, then run `po sync` and select that preset. No mode activation is required. To omit Workflow, remove the layer and check that `default.packages` does not also include it.

A launcher using code mode needs a preset that allows both `discover` and `exec` in the workflow owner and each managed agent. The run saves this requirement for recovery. `dynamicWorkflow.agent` and managed steps with `jobTools` always require the pair. If a preset or tool policy blocks either tool, the host reports the conflict before prompting. Other workflows launched without code mode retain their existing tools.

## Define a workflow

Create a `*.workflow.yml` file:

```yaml
name: verify

jobs:
  test:
    steps:
      - name: Run tests
        run: pnpm test

  lint:
    needs: test
    steps:
      - name: Lint
        run: pnpm lint
```

`run` commands execute on the host with the workflow process's environment and privileges. There is
no VM, container, or sandbox. Review workflow files as executable code. Runner-specific
`interactiveRun` mappings are available for commands that require a TTY.

A step can also declare `runConfig` (preset, modes, profile, domains, model, thinking)
and `customRun` (a prompt). Launched from the Po server, a `customRun` step runs as a child
session of the launching session with those settings, until the agent has recorded what the step
needs, and `run` and `interactiveRun` steps each get their own RMUX pane. Each run keeps its engine
log in `engine.log` in its run directory. See [automation](https://github.com/agimon-ai/po/blob/main/docs/guide/using-po.md#automation) for the user workflow and the [maintenance guide](src/prompts/help-how-to-workflow/SKILL.md) for authoring details.

## Job-specific tools

Managed Po agent steps can receive a workflow-owned `jobTools` code-mode namespace and a pinned
`workflow-job-tools` skill. Select a folder at workflow level as a default, or override it per job:

```yaml
name: summarize
runConfig:
  preset: copilot
tools: ./tools/shared
jobs:
  report:
    tools: ./tools/report
    steps:
      - name: Summarize
        customRun: Read workflow-job-tools, discover jobTools, then summarize this job.
```

The folder must contain JavaScript `index.mjs` and a non-empty `SKILL.md`. Paths are resolved relative
to the YAML that declares them, before imports and job-template inheritance. Empty paths, control
characters and URL specifiers are rejected. Parsing, listing and inspection never execute the module.
A job's main steps, `preJob` and `postJob` use its selection or the workflow default. `repair.tools`
overrides the default for repair triage. Global phases use the workflow default.

Only trusted, managed Po `customRun` and in-process `interactiveRun` agent sessions receive these
tools, not shell steps, ordinary sessions, or external Claude/Codex CLI runners. Each session uses its
captured workflow config. Global `pre` can run before the worktree YAML is reparsed, so its tools are
not necessarily selected from that worktree. Step `cwd`, `WORKTREE_PATH` and environment variables do
not select or resolve the tools folder.

`index.mjs` default-exports a factory, called once per managed session with:

- `sessionId` and the admitted working directory `cwd`.
- `workflow`: the trusted `PoWorkflowContextService`, including the captured config, job/step identity,
  admitted `jobEnvironment` and `stepEnvironment`, and workflow state reader.
- Injected `fs` and `shell` capabilities. Their methods take a call context as the last argument.
- `signal`: the session tools lifetime, aborted on session disposal or mounting failure.
- `context`: a call context for `fs` and `shell`, aborted with `signal`. Inside `bind(run)`, pass
  `run.context` instead, which also aborts when that exec ends.

Return the existing `PoCodemodeNamespace` contract: name `jobTools`, a non-empty one-line `summary`
(maximum 600 characters), TypeScript `declarations` for discovery, and `bind(run)`. Bind returns flat
named async methods with JSON arguments and results. Each exec gets a fresh binding; keep per-session
state inside the factory, not at module scope. Validate method inputs and honour `run.signal` in long
operations. Use `run.onDispose` for exec-owned cleanup. The host refuses foreign sessions and calls
after cancellation/disposal, and detaches JSON values in both directions. Return `null`, not
`undefined`, for no output.

Agents read the selected folder's pinned skill, discover `jobTools`, then call its typed methods through `exec`. Keep usage judgment in `SKILL.md` and signatures in `declarations`; the maintenance guide covers authoring. Optional `approval` policies must name returned methods and use the existing approval path, never bypass it.

Tools are trusted workflow code running with the host's privileges, not sandboxed code. Review the
folder before launching. Native import caches modules by file URL; editing `index.mjs` at the same
path requires a host restart. There is no direct TypeScript loading, hot reload, or external CLI
bridge. A missing file or invalid factory fails the managed step session rather than silently
omitting its selected tools. The namespace and skill mount and dispose together; disposing them does
not stop the owning workflow or change its recovery rules.

## Step instructions

A workflow can give its managed Po agent steps their own instructions file:

```yaml
instructions: ./AGENTS.md
```

The file replaces the AGENTS.md files the step session would discover from its working directory; it
does not add to them. The path resolves relative to the declaring YAML and is inherited through
`imports` as a default, like `tools`. A missing or unreadable file fails the step session rather than
running it without instructions. Shell steps and external Claude/Codex CLI runners ignore it.

## Explicit role allocation

For a workflow declaring `identity.roles`, first call `workflow.requirements({ workflowPath })`, then
launch with an exact `assignments` map from every required role to a stable profile reference. Roles
used together by one job, reachable child or repair triage must select the same reference. Saved teams,
a launch profile, environment variables and workflow inputs never fill missing assignments.

The slash equivalent is `/workflow-launch <workflow> assign.writer=<stable-ref>`. Public tools and
code mode accept assignments only, never provider bindings or an allocation snapshot. The launch
freezes the effective definition and provider evidence; retries, child execution, reload, resume and
recovery revalidate that evidence without reallocating. Legacy role-bound runs without a snapshot
must be launched fresh or repaired through the existing approved revision-checked repair path.

Allocated agent steps require managed in-process execution and a compatible `po-profile` admission
capability. Help and external agent execution are refused. Roleless phases in an allocated graph run
with no profile. Allocations never grant product authority; the provider derives scope from trusted
host configuration.

## Launch and monitor

Core tools are:

- `list_workflows`: discover workflows.
- `workflow_requirements`: inspect required roles and eligible profiles for a workflow.
- `launch_workflow`: register and start an asynchronous run.
- `workflow_run`: inspect or control a run through supported actions.
- `workflow_tools` (server/web sessions): read failed-run recovery evidence or resume the existing run.
- `workflow_delete_definition`: delete a workflow definition file without deleting run history.

Launch returns after the run is registered, not after all jobs complete. Use status for progress
and wait for a completion notification.

## Dynamic workflows

The package also supplies the `dynamicWorkflow` code-mode namespace: tracked Mastra
workflows composed with `then`, `parallel`, `branch` and bounded `foreach`, with live
`team.run` transcripts. It is available when the `workflow` layer is selected, with no
mode gate. Inside a YAML run, a `customRun` step's agent can use it
for fan-out whose shape is only known at run time, and the run view shows those runs under
that step. See the [code-mode guide](src/prompts/codemode-how-to-workflow/SKILL.md).
Tracker state is in memory per session; it is not persisted with the run record.

An entry in `default.packages` enables Workflow for every preset, even one that does not select the `workflow` layer. A legacy `modes: [workflow]` entry does not enable it.

## Storage, concurrency, and lifecycle

Registry data defaults to `$HOME/.workflow-mcp`; set `WORKFLOW_MCP_HOME` to relocate it. Persisted
records contain workflow and run identity, job and step state, ownership, output locations, and
recovery evidence. The default concurrency ceiling is five runs.

When Team is loaded, Workflow contributes active session runs through Team's `po/background-work`
service. That contribution reconnects after Team is replaced and is removed when Workflow unloads.
Reconciliation distinguishes stale registry records from live runs; do not assume every run
outlives its parent session.

Each workflow or repair step can launch commands and model-backed agents, consuming provider quota
and repeating external side effects.

## Recovery

Recovery is available only for records in a terminal failure state. A recovery claim atomically
adopts the eligible failure, validates the evidence, and transfers ownership to the replay session.
Live controls remain scoped to the owning session. Recovery does not launch a second copy beside a
still-running job and does not guarantee that parent-session work survives shutdown.

A run's owner may start three recoveries on its own. The count is stored on the run record
(`recoveries`), carried to each recovered generation, and never lowered by a recovery; a dry run,
a restart resume, an approval wake and a coordinator's replay are not counted. From the fourth,
`workflow.recover` needs the person's approval, also in Help mode. A recovery the owner starts
picks up an edited workflow file once, at its start, when the run has no role assignments and was
launched from that checkout; any other run adopts an edit only in Help mode. A record repair that
lowers `recoveries` needs Help mode, like `fixLoopCycle`.

In Normal mode, use `workflow.helpRepair` with human approval to adjust spent fix or continuation
budgets. Steering via `workflow.steer` or `workflow_run` with `action: 'steer'` requires human
approval in Normal mode and for delegated calls. Approval covers the run generation, active step
session and message. Only the owner can steer a running agent step, never an identity- or
secret-bound run. Ambient adoption of live YAML edits remains Help-only.

The pinned [workflow guide](src/prompts/codemode-how-to-workflow/SKILL.md) and
[administration guide](src/prompts/codemode-how-to-workflow-admin/SKILL.md) are available in Normal
mode. `workflowAdmin` reads recovery settings and scaffolds new repository definitions directly.
Overwrites, stored definitions, settings writes and reloads that activate changes require verified
owner approval. Help mode adds two searchable guides for authoring and recovery edit checks.

It also provides the live `workflow-session` context
resource for workflow sessions, and a selected tools folder supplies the managed session's pinned
`workflow-job-tools` skill.

## Workflow sessions

In a server (Po Home) session, a launch runs in the session that asked for it. That session
owns the run (`PO_SESSION_ID`), its step sessions sit directly under it in the rail, and its agent
is told when the run ends. On success the notice lists the run directory and the outputs the
definition declares, and the agent decides what follows from them and its playbook. On failure it
diagnoses and recovers the run itself, within the allowance above.

A child **workflow session** (provenance `workflow-session`) is created only when a person launches
from the UI with required inputs missing: it collects them, then launches and owns the run. Its
environment carries `PO_WORKFLOW_LAUNCHER_SESSION_ID`, naming the launching session, which lists
the run in its Activity group, is told when it ends, and may read its status. Runs owned by
workflow sessions from earlier versions keep working the same way.

- Pass `sessionName` to name that input-collection session. It defaults to the workflow's name,
  then its filename. `name` still names the run context directory.
- A workflow session's rail row shows the run (`workflow · build › test · 4m`, or a failure or
  pause marked like a pending question) through the host's per-session activity line.
- Success is posted to it without starting a turn. Failure wakes its owner agent to diagnose and
  recover within the allowance, then report to the launcher. The owner gets a live brief on every
  turn.
- After a success, a workflow session nobody interacted with asks its launcher to release it, and it
  becomes `stopped · open to wake`. A session whose run failed or paused, or whose agent you
  prompted, stays live until you remove it. Removing or restarting a live workflow session stops its
  run.
- Recovery is refused from any session other than the owner while the owner is live.

## Native execution contract

Input defaults fill missing keys only. Entry choices override step choices, then launch choices.
An undeclared choice warns and uses `choices.default` when declared, otherwise it inherits the
merged step and entry `runConfig` without a choice overlay. Omit command and runner to use local
defaults even when reachable steps share no common command. Explicit unsupported commands,
runners and presets still block launch. A trusted implicit step preset can fill an omitted preset.

Agent steps require an effective `runConfig.preset`; collecting missing inputs in a workflow session requires `sessionConfig.preset` or top-level `runConfig.preset`. Selection projects preset, modes, profile and domains unchanged. `subagentModel` and `subagentThinking` set Team preferences independently of the step model.

The native host requires execution-state inspection before creating agent steps. After settlement it waits for idle, no pending messages and a known background snapshot without core holds or holding-provider errors before checking decisions. Unknown ownership waits closed without consuming reminders; stops interrupt reads and retry delays. Running commands stop holding an inline step after five idle minutes, but its decision gate still runs before session release.

A success wakes the run's owner to continue its applicable playbook; in a workflow session it is informational there and wakes the launcher instead. Errors wake the owner by queueing a persisted custom message; a launcher that does not own the run receives an error notification rather than a competing recovery turn. The owner checks evidence and recovers within its allowance. A parked run waits for the person's approval decision. User-requested stops do not trigger diagnosis or automatic restart.

## Development

```bash
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-workflow
```

## Upgrading from the CLI releases

The `workflow-mcp` and `po-workflow-mcp` commands, `launch-command` and run-local launchers were
removed. A workflow that still declares `launch-command` or `launcher` is rejected; delete the key.
Storage paths and registry records are unchanged. Let runs started by a CLI release finish on that
release before upgrading, and remove any `.po/hooks.yaml` entry that points at the old CLI path.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
