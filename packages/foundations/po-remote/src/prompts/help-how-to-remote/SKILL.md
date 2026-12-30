---
name: help-how-to-remote
description: 'Maintain @agimon-ai/po-remote: the remote access gateway for a Po host, with the tunnel, pairing, device trust, passkey step-up, the dev proxy and host federation.'
---

# Maintain Remote Access

Read the package [README](../../../README.md) first.

## What lives here

- `services/remoteRuntime`: the tunnel listener and the sealed gateway. Every tunnel request passes its origin check, device check and Session MCP route checks here before it reaches the host.
- `services/remoteAccess`, `remoteAccessSettings`, `remoteAccessStore`, `remoteGuardPolicy`: remote access state, its settings file and the origin policy.
- `services/tunnelProcess`, `tunnelOutput`, `pairingFlow`, `remoteRoutes`, `remoteApi`: the tunnel process, pairing and the `/api/remote` routes.
- `services/deviceAuth`, `deviceSessions`, `deviceTrust`, `hubDeviceTrust`, `webauthn`, `webauthnPolicy`, `nativePushRegistration`: paired devices, trusted native devices, passkeys and step-up.
- `services/hubFederation`, `publicFileShares`, `devProxy*`: host federation, public file links and the dev proxy.

## Rules

- po-core never imports this package. Shared route names and types live in `@agimon-ai/po-remote/remoteContract`; the Session MCP route checks live in `@agimon-ai/po-core/sessionMcpContract`.
- Gateway logic is security-critical. Change it only with a test in `tests/unit/server/remoteRuntime.test.ts` that pins the old and new behaviour.
- A paired phone reaches host APIs only through the sealed gateway. Never forward an unsealed `/api/` request from the tunnel.
- Cloud never loads this package. Anything Cloud needs belongs in `@agimon-ai/po-federation` or po-core.
