---
name: help-how-to-session-mcp
description: "Maintain @agimon-ai/po-session-mcp: the Session MCP server that lets outside MCP clients use one session's tools, with OAuth clients, grants and conversation setups."
---

# Maintain Session MCP

Read the package [README](../../../README.md) first.

## What lives here

- `services/sessionMcpServer`: the Node composition the CLI hands to the headless server (`createSessionMcpServer`). The route checks the remote gateway needs live in `@agimon-ai/po-core/sessionMcpContract`.
- `services/sessionMcpRoutes`: the public MCP endpoint, OAuth discovery, authorize and token, and the host management routes. Cloud's session Durable Object mounts the same routes through the `./host` entry.
- `services/sessionMcpHandler`: one MCP request against a session's tool surface.
- `services/sessionMcpAuthorization`, `sessionMcpRegistrationStore`, `sessionMcpConversations`, `sessionMcpActivity`, `sessionMcpFiles`, `sessionMcpState`: OAuth clients and grants, durable registrations, reserved conversation sessions, the call ledger, and their files.

## Rules

- po-core never imports this package. The contract it implements (`PoSessionMcpServer`, the activity snapshot and the tool surface types) lives in `@agimon-ai/po-core/sessionMcpContract`.
- The public URL comes from the host's remote-origin service. Never hard-code an origin or trust a request's Host header.
- Phones may only reach the routes `isSessionMcpPhoneRoute` admits. Widening that check widens what a paired phone can manage.
- The `./host` entry carries no Node-only module, because Cloud bundles it into a Worker.
