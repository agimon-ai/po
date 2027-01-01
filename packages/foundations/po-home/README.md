# @agimon-ai/po-home

Home tabs and widgets that your assistant fills for Po

## Requirements and selection

Requires Node.js 24 or newer. Optional Pi peer compatibility is declared in [package.json](package.json).

Add `@agimon-ai/po-home` to the appropriate selected package list in `.po/presets.yaml`. The package's `poServer` metadata identifies its native server entry.

## Use

Run the registered command in a Po session:

```text
/po-home
```

Show Home tabs

The generated implementation posts that description as an informational notification. Its behavior is defined in the routed command and `src/services/extensionService`.

## Mount ownership

Build mutable state once per mount, never at module scope. Declare required services in the root inject list. Use Effect.acquireRelease for resources and Effect.forkScoped for workers. Pass the caller signal to PoInvocation.runExit per operation. Resolve optional dependencies with scope.resolve at use time or return per-binding cleanup from scope.follow.

## Session admission

For queued session work, subscribe with session.onAdmissionReady?.(drain) and run the returned unsubscribe in a scope finalizer. Never wait for readiness during startup or poll. For automatic revival use sessions.revive(sessionId, { automatic: true }); respect pauses. Keep a stable requestId per logical admission and never retry side effects.

Inside the session root's Effect.gen, let drain schedule a single queue worker for the current binding:

```ts
const unsubscribe = session.onAdmissionReady?.(drain);
if (unsubscribe) yield * Effect.addFinalizer(() => Effect.sync(unsubscribe));
```

Recheck ownership before placement. Pass the saved requestId as the third argument to admitMessage and acknowledge only after admission, not after turn settlement. If recovery returns paused or not_found, leave the record pending. A session_ready hook, session.started, and inspectCapabilities().ready are not admission signals.

## Help and authoring

The package publishes `src/prompts/help-how-to-home/SKILL.md` through a named resource route and `llms.txt`. Keep additional guides package-owned and in the publish allowlist; do not export Markdown or copy it into `dist`.

The build generates host entries from named `src/extensions` routes. For extension layout, scoped services and lifecycle obligations, follow [Po architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions).

## Development

Run the package's `build`, `typecheck`, `test`, and `lint` scripts from this directory. Use `npm pack --dry-run` to inspect published contents before release.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
