---
name: codemode-how-to-self-improve
description: "Reload Po's own packages, refresh this session's mode, domain and profile config, or propose an owner-approved change to Po config or guidance with durable history and rollback, without restarting Po or reopening the session. Use in Help mode after changing a plugin, adding or removing a package, editing presets.yaml, a domain or a profile, or when you find a gap in Po's own config, rules or skills."
---

# Reload Po packages with `selfImprove`

`selfImprove` exists only in Help mode, only for the main agent, and only on hosts that can reload (not the edge). Run `discover({ namespace: 'selfImprove' })` for signatures.

## Where to work

- Develop and test plugins in **workspace** scope. A workspace reload touches only this workspace's sessions.
- Leave host plugin files alone unless the person asked. When package watching is enabled, saved changes can reach every session on the host.
- Reload and sync are separate. `reload` applies what was last synced and never runs `po sync`; `sync` runs `po sync` once and stages new builds for new sessions without touching live ones. Each outcome says when you might need the other: a reload that finds drift says "you might need to run selfImprove.sync()", a sync that staged changes says "you might need to run selfImprove.reload(...)". Native and MCP app builds stay deferred.
- Install missing development dependencies first. For untracked build inputs or packages outside sync, build manually. If automatic sync is disabled (`PO_AUTO_SYNC=0`), run `po sync` in the same environment before retrying stale output. Never grant workspace trust on the person's behalf. Server runtime changes need a restart.
- In a named checkout environment (`--environment dev`, `test`, `staging` or `local`), package-source watching is off unless `server.watchPackages` enables it. Reload the scope that selects the package, usually `host` there. Reload and supervised recycling retain the selected home. Listener port settings apply only on the next launch; active-work gates may defer recycling.

## Plan before activation

Call `selfImprove.plan({ packages: ['@agimon-ai/po-help'] })` before reloading. Omit the argument for all changes. Review missing packages, drift, owner approval, additional host packages and unmeasured builds. The plan is read-only and conservative when different scopes have different copies. It cannot authorize a change. Re-plan after a sync or parent reload instead of reloading every listed scope.

Use `selfImprove.operations()` to recover this session's recent receipts and `selfImprove.operation(id)` for a specific result. With po/db available, receipts survive namespace replacement. A queued record alone does not prove an operation ran. If a receipt is missing, still queued after replacement, or carries a storage warning, verify status and plugin failures before deciding what remains. Never repeat a mutation just to find out if it succeeded.

## Reloading

1. `selfImprove.status({ scope })` (read-only) lists each package's live and synced reload identity and whether sources drifted from the synced builds. Read it first.
2. `selfImprove.reload({ scope, packages? })` returns `{ operationId, state: 'queued' }` at once. Packages can have mixed outcomes. Some replacements mount alongside the running build. Under a stop-first policy, Po stops the old build before starting the new one, so a failure can leave the package unavailable. A session reload applies after the current tool round ends, so do not wait for it in the same `exec`. End the round; do not tell the person it is merely queued.
3. When it finishes, Po sends you a follow-up message with the outcome. Pass it on to the person without being asked. `selfImprove.operation(operationId)` returns the same outcome in a later `exec`:
   - `applied`: every package installed. Installed packages no longer declared were removed (`result.removed`).
   - `partial`: some packages failed (`result.failed`) while others may have installed or been removed. Check `selfImprove.plugins()` before assuming an old build still runs.
   - `failed`: the requested reload failed. Check the live state before retrying. `error` says why.
   - `result.advisory`: a next step, such as running `selfImprove.sync()` when `result.syncNeeded` is true.
4. The model sees new tools on its next request. Old tool handles from before the reload are refused.
5. During probation, repeated failures or a crash can trigger rollback when a previous build is available. On successful rollback, `selfImprove.plugins()` records `stage: 'runtime', previous: 'restored'`. A package that applied new database migrations is never rolled back automatically (`stage: 'rollback', previous: 'lost'`): tell the person.

## Syncing

`selfImprove.sync({ scope })` is queued like a reload and runs one `po sync`. Live sessions keep their generations; the outcome lists `syncResult.changedPackages` and recommends a reload when anything changed. If automatic sync is disabled (`PO_AUTO_SYNC=0`), it refuses; run `po sync` yourself.

## Host scope

`scope: 'host'` changes every session, so `reload` and `sync` there need `expectedRevisions`: exactly the changed packages from `status({ scope: 'host' })`, each with `built ?? removalRevision`. A `remove:` value authorizes withdrawal of that running revision only. If neither is available, stop. The call opens an approval card only the host owner can decide; it shows those packages and revisions. Nothing is queued until the owner approves, and Po refuses the replay when any other host package changed since, or any approved revision went stale: run `status` again and ask again. `confirm` grants nothing and is refused. `session` and `workspace` calls run directly.

## Refreshing config

After editing `presets.yaml`, a domain, or a profile's env or binding, call `selfImprove.refresh({ axes })` with any of `'preset'`, `'domains'`, `'profile'` (default: all three). It re-applies the session's current names from disk, so no rename or reopen is needed. It is queued like a reload, applies after the current tool round, and reports its outcome the same way. A `profile` refresh reconnects its secret provider.

Domain code-mode scripts load once when the session opens; a new or changed domain script needs the session reopened.

## Checking health

`selfImprove.plugins()` lists packages whose current build failed to load or install, by scope, with the reason and whether the previous build still runs. Read it before and after a reload instead of guessing from missing tools.

## Proposing a change

For changes to Po session or host setup at the supported paths below, propose the fix instead of editing it directly. This is not the route for explicitly requested development of repository-owned plugin or package source. Edit those source files, including `plugins/<plugin>/skills/<name>/SKILL.md` and package `src/prompts/`, with normal file tools under repository instructions, lint and tests. Preserve all write restrictions and runtime approval gates; an unsupported proposal path is not a file-hook denial. See @skill:help-how-to-help for the distinction. Source changes and live activation are separate; use the sync and reload procedures above only when authorized.

1. `selfImprove.propose({ target, path, content, gap, rationale, verification })` with the **whole** new file. Targets: `config`, `domains`, `presets` (fixed paths under `.po/`, no path needed), `lint-rules` (`.po/lint/`), `review-rules` (`.po/review/`), `mcp-config` (`.mcp.json`), `model-guidance` (`AGENTS.md`, `CLAUDE.md`), `skill` (`.po/**/skills/<name>/SKILL.md`), `prompt-template` (`.po/agent/prompts/`). Profiles go through `profileAdmin`.
2. Po validates the target, path and file before any card, then opens an approval card only the host owner can decide. It shows the exact diff (secrets redacted for `mcp-config`; over 60 KB is refused, so split it), the gap, rationale and your verification plan. Nothing is written until they approve. If the file changed meanwhile, nothing is written; propose again.
3. Once applied, Po queues a session refresh (never a host reload). Run your verification, then `selfImprove.recordOutcome({ proposalId, verdict, evidence })` with what you observed.
4. `selfImprove.proposals()` lists history. `selfImprove.rollback({ proposalId })` asks the owner to restore the exact prior bytes; the card warns when the file was edited since.

Proposals need `po/db` and `po/fs`; without them (edge hosts) they refuse and change nothing.

## Mistakes to avoid

- Calling it from a subagent: refused. Do the reload in the main agent.
- Retrying in a loop: one failure means fix the code or build, then reload once.
- Presenting a restart as a reload: if a change needs a restart (provider overrides, MCP plugins), tell the person and let them reopen the session.
