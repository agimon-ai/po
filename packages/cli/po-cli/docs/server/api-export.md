# Export compiled client contracts

After installing the host and workspace packages, run the installed CLI in the workspace. Trust the configured contract modules first: export imports modules from every configured preset even when `--preset` filters the output.

```sh
po sync
po api-export --out ./api-schema --strict
# Select a different session composition:
po api-export --out ./api-schema --preset copilot --strict
```

The command composes the host root and the workspace live and reads each selected server package's built `poServer.contracts.dist` straight from its installed package. Each contract module is imported in a bounded child process; the command never imports a server plugin, installs packages, or starts servers. A package without a readable contract is recorded as a coverage gap. Run `po sync` first if the configuration names packages that are not installed yet.

The export contains:

- `openapi.json`: OpenAPI 3.1 HTTP operations, scoped plugin paths, request and response schemas, authentication, and named SSE payload schemas in `x-sse-events`.
- `asyncapi.json`: AsyncAPI 3.0 Chord calls, subscriptions and state deltas, session methods and reconstructed state, and selected extension methods and channel payloads. `x-po` identifies scope, service, member, direction through the operation action, and operation kind.
- `manifest.json`: selected host, workspace and session modes, contract fingerprints (the generation is always `live`), composition fingerprints, package and protocol versions, explicit dynamic values, coverage gaps, and SHA-256 hashes of both documents.

The host and workspace scopes use their own default presets. `--preset` changes only the session composition. Local WebSockets carry Chord JSON text frames; remote WebSockets carry sealed envelopes around those frames. Channel operations describe decoded payloads. The selected package's `service` and `member` identify plugin calls carried through `po.hub.invoke`.

Export with `--strict` in CI. An incomplete export is still written for review, but the command exits with status 1. Missing third-party declarations do not prevent normal sync. Dynamic tool, provider and author-capability values are listed explicitly; exporting a schema does not freeze runtime capabilities or prove a client compatible.

Compare committed artifacts for API drift, then validate actual client requests, server responses and decoded socket traffic against their operation schemas. Verify the document hashes before consuming a bundle, since the manifest is written last. The web client contract tests exercise real HTTP handlers; the core contract tests use the public Pi and Chord codecs and independent OpenAPI and AsyncAPI parsers.

## Declare a package contract

With `po-build`, add `src/exports/apiContracts.ts`; the build writes its contract metadata automatically. A host with a custom build declares matching source and output paths itself, for example:

```json
{
  "poServer": {
    "entry": "./src/extensions/server.ts",
    "dist": "./dist/extensions/server.mjs",
    "scopes": ["session"],
    "contracts": {
      "entry": "./src/exports/apiContracts.ts",
      "dist": "./dist/apiContracts.mjs"
    }
  }
}
```

Keep the contract entry separate from the runtime. Its graph must be free of handlers, lifecycle hooks, environment reads and service initialization. Declare every imported runtime dependency in `dependencies`, including `typebox` when using it. Undeclared imports can be accidentally bundled and behave differently after compilation.

```ts
import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

export default defineApiContract({
  version: 1,
  http: [
    {
      id: 'status',
      scope: 'session',
      basePath: 'example',
      path: '/status',
      method: 'GET',
      authentication: 'owner',
      description: 'Read status.',
      responses: {
        '200': {
          description: 'Current status.',
          schema: {
            type: 'object',
            properties: { ready: { type: 'boolean' } },
            required: ['ready'],
          },
        },
      },
    },
  ],
  sockets: [],
  dynamic: [],
});
```

Source schemas use JSON Schema draft-07, including TypeBox output. The exporter namespaces local references and translates tuple keywords for OpenAPI 3.1. Use self-contained local references, without `$id` or remote references. An API-free server plugin should declare empty `http` and `sockets` arrays. Use `gaps` for known missing declarations; never use an unconstrained schema to hide missing coverage.

The exporter is a separate `api-export` command, not a `sync` flag. For a local distribution build, use a built CLI and run these commands from the repository root:

```sh
node packages/cli/po-cli/dist/bin/cli.mjs sync
node packages/cli/po-cli/dist/bin/cli.mjs api-export --out /tmp/po-api-schema --strict
```

OpenAPI uses direct settings routes, plural `plugins` mounts, and workspace-nested session resources. AsyncAPI declares `/api/ws`, `/api/workspaces/{workspaceId}/ws`, and `/api/workspaces/{workspaceId}/sessions/{sessionId}/ws`. The host channel also declares the routed workspace and session operations available through the aggregate hub connection. `x-po.transportScope` identifies the addressed channel separately from the operation's composition scope.
