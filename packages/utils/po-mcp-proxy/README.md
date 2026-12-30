# @agimon-ai/po-mcp-proxy

Aggregate downstream MCP servers behind one endpoint, or embed the proxy in a host that owns its UI and lifecycle.

This is Po's workspace port of `@agimon-ai/mcp-proxy`. Start the local Po server for the same home before serving. The proxy uses its authenticated registry for workspace runtimes, ports and child processes. There is no local registry fallback. The executable is `po-mcp-proxy`.

Requires Node.js 22.13 or newer and the `zod@^4.4.3` peer.

## Start a proxy

Configuration can start local programs and forward requests with credentials. Review it before launching; a proxy is not a sandbox for its downstream servers.

```yaml
# mcp-config.yaml
mcpServers:
  filesystem:
    command: npx
    args: ['-y', '@modelcontextprotocol/server-filesystem', '${HOME}/Documents']
```

```bash
npx @agimon-ai/po-mcp-proxy mcp-serve --config ./mcp-config.yaml
```

An MCP client can launch the same command through its own configuration:

```json
{
  "mcpServers": {
    "mcp-proxy": {
      "command": "npx",
      "args": ["-y", "@agimon-ai/po-mcp-proxy", "mcp-serve", "--config", "./mcp-config.yaml"]
    }
  }
}
```

Use `po-mcp-proxy --help` and each subcommand's `--help` for current flags.

## Exposure modes

Select with `mcp-serve --proxy-mode <mode>`:

| Mode             | Client-facing behavior                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `meta` (default) | `describe_tools` carries the capability catalog; `use_tool` calls discovered tools                                                 |
| `search`         | Compact `describe_tools`, searchable `list_tools`, and `use_tool`                                                                  |
| `flat`           | Downstream tools and resources are exposed directly; clashing names are server-prefixed. Skills can still require `describe_tools` |
| `group`          | Each server gets `<server>__describe_tools` and `<server>__use_tool`; calls use that server's plain downstream tool name           |

Discover a tool's schema before calling it. In meta/search mode, `use_tool` accepts `{ toolName, toolArgs }`; qualify ambiguous names as `server__tool`. Skill instructions are read through discovery, not executed as tools.

## Configuration and precedence

`--config` is repeatable and accepts JSON or YAML. Later files replace servers with the same name. `proxy` and `skills` merge per field, `id` uses the last supplied value, and declared remote configuration sources accumulate. Every explicitly named local file is required; empty files contribute nothing.

Transport settings are resolved from local layers before remote configuration is fetched. Do not put listener transport, host, port, or keep-alive choices only in `remoteConfigs`.

Downstream servers may use local stdio commands or URL-based HTTP/SSE connections. `${ENV_NAME}` interpolation applies to configured values. A disabled server is skipped. `config.toolBlacklist` hides named tools and refuses their execution; it does not isolate the server process. `config.omitToolDescription` omits descriptions from listings without changing the tool schemas available through discovery.

File skills are configured with `skills.paths`. Each `SKILL.md` needs `name` and `description` frontmatter. Earlier paths win on duplicate names. MCP prompts with that frontmatter, or an explicit `config.prompts.<name>.skill` mapping, can also become skills. File skills win over prompt skills; `skill__` prefixes resolve clashes with tool names.

## Authentication boundaries

URL servers support bearer tokens, OAuth, or a host-resolved API key. Prefer `bearerTokenEnv` over literal credentials:

```yaml
mcpServers:
  api:
    url: https://example.com/mcp
    bearerTokenEnv: MY_API_TOKEN
```

`auth: oauth` selects OAuth; `auth: false` disables automatic OAuth selection. Pre-registered clients use `oauth.clientId`, optional `clientSecret`, `scope`, and `redirectUri`. `oauth.grantType: client_credentials` is available for machine-to-machine clients. Without an explicit auth choice, bearer tokens or credential-bearing headers are used when present; other URL servers fall back to OAuth. Ordinary non-credential headers can accompany OAuth.

A declared API key never falls back to OAuth. An embedded host supplies `auth.resolveUrlCredentials`, returning exactly one bearer or declared header for each connection. Missing keys fail closed. Never put those keys in URLs, logs, configuration, or global environment variables. Credential-bearing requests reject redirects and cross-origin destinations; remote key endpoints require HTTPS, with plain HTTP allowed only for loopback.

Authorization-code OAuth supplies an authorization URL and defaults to a loopback callback at `http://127.0.0.1:19876/callback`. File-backed tokens live under `~/.mcp-proxy/oauth` with `0600` permissions. They are bound to their issuing URL, so repointing a server does not replay its old credentials to another host.

Refresh happens before a request near saved expiry, or after a 401, not on idle timers. File-backed stores coordinate rotating tokens across processes with a lock; lock failure fails closed. An in-memory fallback coordinates only within its process. Older tokens without expiry refresh on 401. Transient failures retain credentials; rejected grants can require authorization again. A changed callback address does not replace the client that issued a valid refresh token.

Embedded session-only URL servers can use `MemoryTokenStore` in `connectToServer`. That override survives reconnects without reading persistent credentials, and `removeServer` clears it. Memory-store OAuth uses an in-process callback listener rather than rendezvous files. Dynamically added servers are not written to the config-source definitions cache.

## Results and discovery cache

The output guard caps combined text at 50 KiB, 2,000 lines, and structured content at 16 KiB by default. Oversized text returns a preview and a path to the full owner-only temporary file. The `_meta['agiflowai/outputGuard']` report records sizes. Images and other non-text blocks are not capped by this guard. It limits context volume, not the trustworthiness of content.

Tune `proxy.outputGuard.{maxBytes,maxLines,structuredMaxBytes}`. `proxy.outputGuard: false` or `MCP_OUTPUT_GUARD=0` disables it. Full spill files may contain sensitive data and need the same access and retention care as tool results.

A matching definitions cache allows lazy downstream connections; missing or stale cache data triggers eager discovery and a fresh background cache write. Cache identity includes configuration and proxy version. With multiple config layers, the ordered list contributes a digest so different compositions do not share a catalog accidentally.

For explicit warming:

```bash
npx @agimon-ai/po-mcp-proxy prefetch --config ./mcp-config.yaml --definitions-out ./.cache/mcp-definitions.json
npx @agimon-ai/po-mcp-proxy mcp-serve --config ./mcp-config.yaml --definitions-cache ./.cache/mcp-definitions.json
```

Prefetch can download packages and connect to servers for discovery. Use `--dry-run` to inspect package work. `--clear-definitions-cache` on prefetch or serve removes discovery metadata and forces a cold start; it does not revoke credentials.

## Runtime ownership

The default listener transport is stdio. HTTP and `stdio-http` are also supported. The latter bridges to an existing HTTP runtime or starts one; managed runtimes normally stay alive after the last bridge exits. Set `--auto-disconnect` or `proxy.keepAlive: false` to stop them when the last bridge leaves. Direct HTTP and `--prestart-http` runtimes need explicit shutdown with `po-mcp-proxy stop`.

An embedded container is an owner, not a global singleton. Share it only within compatible working-directory, credential, configuration, and permission boundaries. Creating another container creates another client manager; it does not automatically pool unrelated sessions' transports. Borrowing one owner's tools does not transfer disposal authority to each consumer.

```ts
import { createProxyContainer } from '@agimon-ai/po-mcp-proxy';

const proxy = await createProxyContainer({
  workspaceRoot: '/absolute/path/to/checkout',
  configFilePath: ['./mcp-config.yaml'],
  environment: { MY_PLUGIN_SETTING: 'value' },
  startupMode: 'background',
});
try {
  await proxy.connectionsSettled;
  // Inspect clientManager state and discover schemas before calling tools.
} finally {
  await proxy.dispose();
}
```

`blocking` is the default startup mode. `background` returns before connections settle; individual failures arrive on `clientManager.onServerStateChange`, while `connectionsSettled` never rejects. Subscriptions replay current server state. `lazy` registers configuration and cached definitions without starting servers until needed, and does not save an empty discovery cache when no definitions exist.

Disposal is idempotent: it cancels connection attempts and reconnect backoff, closes late connection results, and attempts all cleanup even if one operation fails. Failed construction also releases acquired resources.

Output-schema validation is strict by default. Embedded hosts can opt into `outputSchemaValidation: { mode: 'warn', onWarning }`. Bounded warnings contain identifiers and schema paths, not result values. Malformed output descriptors no longer hide unrelated tools; output mismatches return the actual result without replaying the call. Input validation, authentication, negotiation, and resource binding remain strict. Observer failures do not interrupt tool execution.

## Verify

Run `pnpm test` from this package. Expect the credential reference tests to resolve credentials
on a copy without changing stored configuration.

## License and provenance

AGPL-3.0 © AgiflowIO. This package ports `packages/mcp/mcp-proxy` from public-packages-internals and retains its upstream license declaration, public API, CLI flags, and persistent runtime identities.

Corresponding source is shipped directly in the published package under `src/` and is also available in the repository under `packages/utils/po-mcp-proxy` (matching the release tag `@agimon-ai/po-mcp-proxy@<version>`). Rebuild the compiled artifacts from source with `pnpm install --frozen-lockfile && pnpm --filter @agimon-ai/po-mcp-proxy build`.
