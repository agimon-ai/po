# Workspace services

Choose the owner by asking what can safely outlive the calling session. A contract's declared scope alone does not tell you where a running copy lives. See [server scopes](../architecture.md#hierarchy).

## Choose an owner

1. **Can the operation run on immutable input alone?** Prefer a pure function. It needs no service lifetime.
2. **Must the implementation hold session authority or private state?** Keep it in the session. Examples include approval state, tool registrations and subscriptions to the conversation. Extract only the parts that can run without that authority.
3. **Can two sessions use the same instance concurrently?** If so, put the engine in `src/services/workspaceEngine/` and publish its workspace contract from `src/extensions/workspaces/(backend)/root.server.ts`. Its constructor must not require session services. Keep heavy shared resources under `resources.acquire`.
4. **Do callers need a session API?** If not, inject the workspace contract directly in `src/extensions/workspaces/sessions/(backend)/root.server.ts`. If needed, add a thin `sessionProjection` service there with a distinct session contract ID. For an injected workspace contract named `po/example-engine`, set the session contract's `projectionOf` option to `'po/example-engine'`. This metadata documents delegation; it does not grant access.

To generate both roots and services, use these `scaffold-po-extension` variables. Omit `workspaceBacked` for the default session template.

```yaml
packageName: po-example
packageDescription: Inspect workspace documents
packageKeyword: documents
commandName: inspect-documents
commandDescription: Inspect workspace documents
workspaceBacked: true
```

## Pass authority per call

Let the session supply only the authorized operation and cancellation signal for this invocation. For example:

```ts
import type { PoInvocationCapabilities } from '@agimon-ai/po-contract';

type ReadCall = PoInvocationCapabilities<{
  readText(path: string, signal: AbortSignal): Promise<string>;
}>;

async function firstLine(call: ReadCall, path: string) {
  const text = await call.readText(path, call.signal);
  return text.split('\n', 1)[0];
}
```

Do not cache the call, its closures or private results in the engine. For Effect operations, provide narrow requirements with `Effect.provideService` at the session boundary. If coordination across calls is unavoidable, acquire a generation-bound `makeSessionAttachment` handle inside the consuming session's scope and keep it private. A session ID is not an authorization token.

`workspace-invocation` rejects public same-ID shadows, workspace factories capturing session contexts and module-level current-session state. `workspace-invocation-review` warns about session-ID maps, broad session parameters and unscoped attachments. Static checks cannot prove isolation. Test two sessions reading the same path with different permissions, cancel one call and verify the other's result. Close one session and confirm the other can still use the engine.

## Inspect ownership and reload

Check `brain.services()` from the consuming session. Read each binding's `provenance` before choosing a reload scope:

| Provenance               | What changed                                                                           | Reload scope     |
| ------------------------ | -------------------------------------------------------------------------------------- | ---------------- |
| `native`                 | Implementation at its declared scope                                                   | Its owning scope |
| `inherited`              | Workspace engine used by the session                                                   | `workspace`      |
| `session-projection`     | Session facade, not the engine named by `projectionOf`                                 | `session`        |
| `session-local-fallback` | Workspace-declared implementation built locally because the parent does not provide it | `session`        |

Enabling a layer for one session never promotes its local copy into the workspace or enables it for siblings.

On reload-capable hosts, the main agent in Help mode can use the following steps. Replace `name` with the full package name, for example `'@agimon-ai/po-example'`.

1. Run `selfImprove.plan({ packages: [name] })` and `selfImprove.status({ scope: 'workspace' })` (use `'session'` for a local change). Compare live and synced builds and review affected dependents. If sources drifted, request `selfImprove.sync()` separately and re-plan. Reload never syncs.
2. For a changed workspace engine, explicitly request `selfImprove.reload({ scope: 'workspace', packages: [name] })` first. This can affect siblings. Respect approval gates. A session reload never escalates to workspace scope.
3. Inspect `selfImprove.operation(id)` with the returned operation ID and re-plan. For a changed projection or fallback still needing replacement, use `selfImprove.reload({ scope: 'session', packages: [name] })`. End the tool round before checking that session reload.
4. Queued does not mean successful. Recheck status and dependent reconciliation, especially after mixed results or a stop-first replacement. Inspect `selfImprove.plugins()` for failures before retrying. A failed stop-first replacement can leave a service unavailable.
