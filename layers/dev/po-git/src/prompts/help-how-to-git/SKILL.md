---
name: help-how-to-git
description: 'Diagnose and configure po-git worktree sessions: sparse profiles, worktree setup, remote auth, refusal codes, orphan cleanup and Logsink evidence.'
---

# Diagnose and configure po-git

Agents use worktrees through [codemode-how-to-git](../codemode-how-to-git/SKILL.md). This guide is for the person's Help session: finding why a worktree, sync or workflow failed, and changing the repository settings that control it. The [package README](../../../README.md) is the reference for every setting named here.

## Diagnose in three steps

1. **State.** In code mode, `worktrees.list()` shows each record's branch, path, `relationship`, `live` and `setupStage`; `worktrees.profiles()` shows the sparse profiles the repository offers at its base. `worktrees.prune({ dryRun: true })` lists orphaned records and checkouts without touching them.
2. **Evidence.** Query Logsink for the package with `logsink.search({ scope: 'history', startTime, endTime, service: 'po-git', level: ['warn', 'error'] })`. Package records carry no `sessionId`, so a session-scoped search finds none; bound the window instead. Events are `po.git.operation.failed`, `po.git.operation.completed`, `po.git.reconcile.failed` and `po.git.settle.failed`; read `git.operation` and `error.code`. Setup output lives in the child's `worktree-setup` runner log, not in Logsink.
3. **Configuration.** Read `.po/worktree.yaml` at the repository root (`setup` commands and the `sparse` block) and the committed profile files it points at. Po reads profiles from Git at the base ref, so an uncommitted profile is invisible.

## Refusal codes

| Code                                                                         | Meaning                                                   | Next step                                                                               |
| ---------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `not_a_repository`                                                           | The session folder is not a git checkout.                 | Open a session inside the repository.                                                   |
| `git_failed`, `git_timeout`, `git_worktree_list_failed`, `git_status_failed` | A git read failed or hung; nothing was assumed.           | Run the same git command in a terminal and fix the repository.                          |
| `no_base`, `no_remote`, `no_upstream`, `detached_head`                       | Po Home pull, push or rebase has nothing to sync against. | Add the remote, push once to set an upstream, or check out a branch.                    |
| `worktree_exists`                                                            | The branch already exists.                                | Choose a new branch name; worktrees never reuse branches.                               |
| `worktree_dirty`                                                             | Close, pull or rebase would lose uncommitted work.        | Commit or stash first; `close` with `force` asks the person.                            |
| `worktree_not_owned`, `main_agent_only`                                      | The caller does not own the worktree or is a subagent.    | Act from the main agent of the session that spawned it.                                 |
| `merge_conflict`                                                             | The parent is mid-merge with conflicts.                   | Resolve and commit, or `git merge --abort`; Po never aborts for you.                    |
| `rift_missing`, `rift_create_failed`, `rift_remove_failed`                   | The Rift engine is absent or failed.                      | Install Rift and run `rift init`, or remove `.rift.toml` to fall back to git worktrees. |
| `auth_failed`, `host_key_unknown`, `host_key_changed`                        | The remote refused Po Home's credentials or host key.     | Fix remote auth (below); trust a new host once with `ssh -T git@<host>`.                |
| `approval_stale`                                                             | The plan changed after the person approved.               | Call the same action again for a fresh approval.                                        |

## Settings

- **Setup commands:** `setup:` in `.po/worktree.yaml`. `setupStage` of `failed` or `unconfirmed` means read the child's runner log; never respawn to retry setup.
- **Sparse checkouts:** the `sparse` block plus committed profiles. Before the first sparse create, the person runs `sparo --policy policy.json init --repo .` once; Po never runs it.
- **Workspace profile:** `metadata.git.sparseProfile` and `metadata.git.extraFolders` in the workspace settings.
- **Remote auth:** Settings, then the repository, then **git remote**. It applies only to Po Home pull, push and rebase, never to the agent's own git commands. The token is write-only and stored outside every repository.

## Orphan cleanup

Run `worktrees.prune({ dryRun: true })` first and show the plan. A non-dry-run `prune` asks the person whenever it would remove or forget anything; Help never bypasses that card.

## Proposing a change to po-git

A self-improvement proposal states what changes and in which file, how to reverse it, and how it will be verified (the package `lint`, `typecheck`, `build` and `test` targets, then `po sync` and a Brain or Logsink check after reload). Wait for the person's approval before editing, then follow `codemode-how-to-self-improve` to reload.
