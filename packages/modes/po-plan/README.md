# @agimon-ai/po-plan

Explore a repository read-only, save a plan, and ask for explicit approval before implementation.

The seeded `presets.yaml` selects Plan in `default.packages`. It starts inactive and requires Node.js 24 or newer.

## Planning and approval

Choose Plan in the mode menu or send `/mode plan`.

Normal planning explores the repository and delegates where available. Custom plan modes can also be defined in host (`~/.po/config.yaml`) or workspace (`.po/config.yaml`) configuration and appear in the Plan picker after `normal`; see `codemode-how-to-plan-admin` for an optional custom `debug` mode recipe. All plan modes use the same stored-plan and explicit exit-approval flow.

Plan keeps the workspace and session artifacts read-only: `write`, `edit`, `files.*` and `fs.*` writes are limited to the session temporary folder, canvas writes to `temporary:` boards, and calls that cannot be verified as read-only are refused. On hosts that dispatch code-mode operations through Po's hooks, Plan refuses unlisted operations and checks them again on approval replay. New Team delegates receive inspection tools only (`read`, `grep`, `find`, `ls`), without MCP tools or extensions. Plan saving and review remain available.

Plan is not a sandbox. It does not stop work that was already running, revoke native modules already loaded by a script, or constrain other sessions.

In code mode, Plan exposes the `plan` namespace (`plan.writePlan(markdown?)`, `plan.recordDecision`, and `plan.decisions`) in place of the direct `write_plan`, `record_plan_decision`, and `plan_decisions` tools; `complete_plan` remains a direct tool. Without code mode, the agent uses those tools directly.

Present a complete Markdown plan with an H1, then save it with `plan.writePlan(markdown?)` (or `write_plan`). Code Mode returns `{ path, written: true }`. The tool saves a unique file under the session artifact folder's `plans/` directory when artifacts are available. Otherwise it uses `plansDirectory`, defaulting to `~/.po/plans`.

After saving, `complete_plan` submits an approval request asking whether to start implementation or continue planning, and the agent ends its turn on the pending receipt. Po resumes the session automatically when the person decides, even after a restart. Only the person's explicit exit approval ends planning. On approval, Po compacts the session before restoring the previous model and starting implementation; if compaction fails, Plan mode stays active. If the previous model is unavailable, Plan exits and warns that it could not restore that model.

## Managing custom plan modes (`planAdmin`)

In Help mode, the `planAdmin` code-mode namespace manages custom plan modes for the main agent:

- `planAdmin.list()` lists custom plan modes shown after `normal`, their source scope, any modes beyond the 30-mode cap (`hidden`), and read errors.
- `planAdmin.save({ scope, id, label, description?, brief })` creates or replaces a custom mode in `host` (`~/.po/config.yaml`) or `workspace` (`.po/config.yaml`) config with host-owner approval. Workspace entries override host entries with the same ID.
- `planAdmin.remove({ scope, id })` removes a mode from the specified scope with host-owner approval.
- `planAdmin.reload()` rereads both configuration files after manual edits and refreshes open pickers.

## Review and edit

The Activity dock's Plan row opens the saved document. Its source view saves edits back to that file and rejects a stale save instead of overwriting a newer version. If that happens, copy your draft before reloading, reconcile it with the latest file, and save again. The agent rereads the saved plan on each turn. The row remains available after implementation starts.

The session API is mounted under `/api/workspaces/<workspace-id>/sessions/<session-id>/plugins/plans`. Rebuild and reload the owning host after package changes; editing source alone does not update a running client.

## Configuration

Set planning models and fallback storage in host `~/.po/config.yaml` or repository `.po/config.yaml`:

```yaml
modes:
  planning:
    main:
      model: provider/planning-model
      thinking: high
    subagents:
      model: provider/research-model
      thinking: medium
    plansDirectory: ~/.po/plans
```

`main` controls the planner and `subagents` the delegated research defaults. Provider calls consume quota. The fallback directory can be absolute, repository-relative, or under `~`; session artifacts take precedence.

## Development

Run `pnpm build`, `pnpm typecheck`, `pnpm test`, and `pnpm lint` from this package.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
