# @agimon-ai/po-task

Persistent, dependency-aware tasks for Po. Task owns the graph and `tasks.json`; Team owns agents and runs. With both selected, Task can delegate pending, unblocked work through Team without merging their stored state.

Requires Node.js 24 or newer and a Po server host. Task and delegation contracts are alpha.

## Enable

The seeded `minimal` and `copilot` presets already select `task`. For another preset, append `task` to its existing `layers`, keeping its other fields and layer order. If you override a home preset in `.po/presets.yaml`, copy the full entry first. For example, this adds Task to the seeded `examples` preset without dropping Workflow. Run `po sync` to prepare the packages, then select the preset.

```yaml
preset:
  examples:
    description: Base preset for the repository's plugin and workflow examples.
    layers: [workflow, task]
```

Add `@agimon-ai/po-team` to the selected preset for delegation. Task alone supports local graph management; no standalone Pi entry is published.

## Use

In code mode, discover `tasks` and read the [task guide](src/prompts/codemode-how-to-task/SKILL.md). `snapshot()` reads the detached graph, including tombstones. `upsert`, `delete`, `clear`, `assign` and `cancel` write through the same reducer and return `{ message, document }`.

```ts
const result = await tasks.upsert([
  { ref: 'design', subject: 'Design the API' },
  { subject: 'Implement the API', blockedBy: ['design'] },
]);
return result.document;
```

The direct `task` tool remains available without code mode and on remote MCP (`poMcp`, including the MCP UI widget `@agimon-ai/po-task/task`). It accepts `upsert`, `list`, `get`, `delete`, `clear`, `assign` and `cancel`; code mode withdraws it from the model to avoid duplicate surfaces. Use `/tasks` (or `/tasks clear`) in a session to list or clear the persistent task graph.

The reducer rejects dependency cycles and illegal lifecycle transitions. By default the board has no task quota. An explicit operator limit applies separately to ordinary and standing tasks. Each upsert still accepts at most 100 entries. New entries are refused at the limit, but updates still apply. A task must be pending and unblocked before assignment. Deleting or clearing refuses active delegations; cancel them first. Cancellation returns the delegated task to pending.

A `timebox` puts a time limit on a task: a duration (`30m`, `2h`, `1d`, `1w`) or a cutoff (ISO with offset, local `YYYY-MM-DD`, local `HH:MM`), given as a shorthand string or `{ window, shift?, target? }`. When a window ends it rolls forward by `shift` (default: the duration itself, `1d` for a date or local time, `2h` for an ISO cutoff) and the 1-based counter goes up. The counter is derived from the anchor and the clock, so ticks write nothing. Changing the window restarts it.

A timebox with a `target` (1 to 24, set at creation) is standing work that never finishes. Each `in_progress -> completed`, or each successful delegation of it, records one run in the current window and returns it to pending in the same write. Day and week windows start at local midnight in the person's time zone (UTC when unknown); the minimum standing window is 1h. `clear` keeps standing tasks, their history and the id counter. Standing tasks cannot be dependency targets. With `@agimon-ai/po-wake` selected, the session supplies each standing task to the assistant wake as a record that is due while the current window's runs are under its target, so an idle trusted assistant is woken to run it. Runs past the target still count.

Legacy `routine`/`perDay` and `deadline` tasks are migrated on read.

## Storage and lifecycle

The default session-tree store is `~/.po/agent/po-task/<session>/tasks.json`. It survives transcript compaction, but does not persist Team membership, intercom, or child-process state. `snapshot()` never creates a store, increments its revision, or replaces the cache. A missing file returns an empty graph; other read failures reject.

| Setting                         | Default    | Purpose                                    |
| ------------------------------- | ---------- | ------------------------------------------ |
| `PO_TASK_MAX_TASKS`             | `uncapped` | Maximum non-deleted tasks per kind         |
| `PO_TASK_STORE_TTL_MS`          | 30 days    | Retention for inactive session-tree stores |
| `PO_TASK_DELEGATION_TIMEOUT_MS` | 20 minutes | Delegation result timeout                  |
| `PO_TASK_STORE`                 | Unset      | Complete store-path override               |

Startup reconciliation removes expired stores and repairs delegations whose owning process is no longer live. Team discovers the selected agent, applies model and tool policy, and owns the run; Task records its terminal result. If Team unloads or is replaced, the service connections rebind without sharing process-global registration state.

The `poWeb` and `poNative` extensions own the task views, Activity tasks section, Home summary, help guides, and tool renderers on web and mobile. Terminal task overlays are retired. Routed declarations live in `src/extensions`, persistence and delegation in services, and saved graph types in models.

## Development

```bash
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-task
```

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
