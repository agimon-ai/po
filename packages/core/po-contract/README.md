# @agimon-ai/po-contract

Portable Po contracts shared across runtime packages: Effect host capability tags, protocol and server service definitions, execution context, JSON helpers, delta operations, and database/environment contract types. Host packages implement the capabilities defined here.

## Exports

- `@agimon-ai/po-contract`: protocol contracts and service tags (`Protocol`, `PoProtocolService`), host capability tags, `PoProtocolError`, `RootBoundReplaceError`, `contractFingerprint`, and `PO_FILE_LIMITS`.
- `@agimon-ai/po-contract/context`: portable execution context types and helpers.
- `@agimon-ai/po-contract/env`: execution environment schemas plus `ExecutionError` and `FileError`.
- `@agimon-ai/po-contract/db` and `@agimon-ai/po-contract/sqlite`: database capability interfaces, `SqliteDatabase`, `SqliteExecutor`, `SqliteMigration`, `applySqliteMigrations`, and `validateSqliteSchemaPrefix`.
- `@agimon-ai/po-contract/json` and `@agimon-ai/po-contract/delta`: `JsonValue` utilities and path-safe delta operations (`PathError`, `UnsafePathError`).
- `@agimon-ai/po-contract/serverContract`: server-side host service keys (`PO_ASYNC_CONTEXT_SERVICE`, `PO_HOST_CRYPTO_SERVICE`, and related contracts).
- `@agimon-ai/po-contract/mcpProjection`, `./mcpSession`, `./mcpTypes`, `./sessionMcpRoutePaths`: MCP session, projection, and route-path contracts.
- `@agimon-ai/po-contract/poPackage`, `./piSettings`, `./moduleResolution`, `./webCompositions`: package manifest, Pi settings, module specifier resolution, and web composition contracts.
- `@agimon-ai/po-contract/locale`, `./observability`, `./sessionFiles`, `./destination`: locale schemas, sanitized logging and tracing (`ObservabilityLive`, `sanitizedLogger`, `sanitizedTracer`), session file contracts, and destination policy helpers.

## Workspace service calls

Use immutable input alone when an operation needs no session authority. Otherwise, construct a fresh capability slice in the session facade for each call:

```ts
import type { PoInvocationCapabilities } from '@agimon-ai/po-contract/serviceInvocation';

type ReadCall = PoInvocationCapabilities<{
  readText(path: string, signal: AbortSignal): Promise<string>;
}>;

function readNote(call: ReadCall, path: string) {
  return call.readText(path, call.signal);
}
```

Use `PoInvocationSignal` for cancellation alone. Pass only authorized operations, never the entire filesystem, shell, or session context. Readonly types do not filter objects at runtime. Do not cache the call or look up the session through ambient state. For Effect operations, require a narrow capability tag and use `Effect.provideService` at the session boundary. Reserve generation-keyed attachments for state that must span calls.

Use distinct contract IDs for the workspace implementation and session facade. Prefer private tags and the curried `defineServiceContract<Shape>()` form to preserve literal IDs and scopes.

## Runtime boundary

Contains no Node-only or browser-only APIs. Packages under `packages/core/*` and `packages/foundations/*` depend on these contracts instead of importing host implementations directly.

## Development

```bash
pnpm --filter @agimon-ai/po-contract build
pnpm --filter @agimon-ai/po-contract test
pnpm --filter @agimon-ai/po-contract typecheck
pnpm --filter @agimon-ai/po-contract lint
```

## License

MIT
