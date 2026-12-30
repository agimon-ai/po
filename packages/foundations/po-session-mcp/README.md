# @agimon-ai/po-session-mcp

Session MCP for Po: outside MCP clients, such as another agent or a chat app, use one session's tools through OAuth clients, grants and conversation setups.

## Requirements and composition

Requires Node.js 24 or newer. Po ships this package as a fixed foundation: the CLI and Cloud compose it, so it is never selected in `.po/presets.yaml`.

## Entries

- `@agimon-ai/po-session-mcp`: `createSessionMcpServer` for Node, which the CLI passes to po-core's headless server, plus the OAuth authorization service. The gateway reads which routes are public, host-only or phone-reachable from `@agimon-ai/po-core/sessionMcpContract`.
- `@agimon-ai/po-session-mcp/host`: the same routes for a runtime that keeps its own files and database, such as Cloud's session Durable Object. It carries no Node-only module.
- `@agimon-ai/po-session-mcp/extensions/web`: the Session MCP settings page, the conversation's MCP tab and dock face (shown only while a session has MCP enabled), and the action that removes a reserved MCP conversation from the rail.
- `@agimon-ai/po-session-mcp/extensions/native`: the phone's Session MCP page, which lists and revokes clients (connecting new ones stays on the computer), and the same setup removal through the owning computer's transport.

po-core never imports this package. The contract it implements lives in `@agimon-ai/po-core/sessionMcpContract`.

## Connect and recover

Start with the server instructions and the tool catalog. Call the advertised `load_context` first if granted, using the exact name shown, including any prefix. Recheck capabilities after a mode change. In Plan mode, saving Markdown is not approval to implement it. Review the exact saved revision in Po; any edit requires a fresh decision.

Use advertised MCP tools directly. New clients on persistent MCP servers (`/api/workspaces/{workspaceId}/mcp-servers/{serverId}/mcp`) use `scope: 'session'` and follow the target session's live tools, skills, approval rules, and bounded foreground QuickJS Code Mode when enabled. Local `exec`, Node `vm`, ambient host access, background execution, and the local Brain graph are not exposed through Session MCP; local-only gaps are reported to the owner via `inspectSessionMcp().unavailable` and the Connect dialog. Use the advertised `session_capabilities` when granted to check this connection's catalog.

Persistent MCP servers keep the same public URL across restarts and owner-confirmed same-workspace moves. While the target session is stopped, the endpoint returns `503` without waking or substituting another session. Moves require a fresh preview and matching server/session revisions, refuse while calls or conversation setups are active, keep signed URLs and API keys working unchanged, and invalidate OAuth tokens so OAuth clients sign in again at the same URL. Permanent deletion tombstones the server ID so it cannot be reused.

Conversation routing requires valid `openai/session` request metadata on tool calls and session skill resource reads. Missing or malformed metadata is rejected without running a tool in the parent or allocating a child. Initialization, tool catalogs, and static UI reads do not allocate a child. Create a dedicated-session (`single_session`) connection if your client cannot preserve correlation.

If a call may have run but the result was lost or withheld, inspect the target session before retrying. A protocol test does not establish compatibility with a live provider connector. See the [Session MCP guide](https://github.com/agimon-ai/po/blob/main/packages/clients/po-web/docs/session-mcp.md).

## Help

The package registers `help-how-to-session-mcp` in Help mode through `src/prompts/help-how-to-session-mcp/SKILL.md`.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## Verify

Run `pnpm test` from this package. Expect the portable state tests to keep registrations and
conversations in the injected filesystem, not on the host disk.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
