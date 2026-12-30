---
name: help-how-to-vault
description: Maintain plugin-owned secret storage, diagnose Vault access and handle credential refresh safely.
---

# Maintain Vault access

Help does not grant credential access. Never request a secret, print a record or key file, or return plaintext through tools, code mode, logs, errors or UI.

## Bind the right storage

Trusted plugin backends resolve storage directly. Use PO_PLUGIN_VAULT_CONTRACT for data shared across environments. Use PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT for the host preference in Settings or the effective session environment. Fence multi-step work with current() and invalidate cached clients with subscribe(). Po verifies the package and its source, assigns its namespace and encrypts records. The plugin handles authentication and provider requests. Never resolve the raw vault, forward the handle or accept a namespace or environment override from a caller.

Use get with a stable record key. Only genuine absence permits authorized Default inheritance. Do not implement a second lookup yourself. Ordinary put and delete operations stay local to the selected environment. Respect revisions and avoid double-scoping mapped profile keys.

## Layered storage

Session reads walk eight layers, highest first: agent profile, the person who started the session, workspace, then host, each with the current environment over Default. The first layer holding a key wins and values are never merged. A mask hides a key from lower layers.

- Use `po/session-plugin-vault` (all layers) or `po/workspace-plugin-vault` (workspace and host) for a `PluginVault`. Read the merged view with `get` and `list`; write, delete or `mask` through `layer({ owner, environment })`. Selectors never take raw ids. No prompts are shown; only your own namespace is reachable.
- Every write names one layer. A plain write of the mask value is refused.
- **Fail closed:** an unverified profile, a person whose grant is missing or expired, or an unreachable cloud throws (`unavailable`, `unreachable`, `revoked`). Never retry the read against a lower layer or treat the error as absence.
- A `conflict` means the profile, person, workspace or environment changed during the operation. Re-read from the start.
- The signed-in person's user layer still reads offline from a local copy; writes need the cloud.

## Refresh once

Use withLock(key, async (signal, locked) => { ... }, signal, 'refresh') to lease the actual record holder. The default lock mode only reads local records. Use the locked handle for that key throughout the callback.

1. Re-read with locked.get(key). Stop if another worker refreshed the record or a prior redemption is pending.
2. Before contacting the provider, persist a pending marker with locked.put(key, pendingMarker, { expectRevision: record.revision }). If the write fails, do not redeem.
3. On success use locked.put(key, success, { expectRevision: marker.revision }). Never replay an uncertain redemption. Reconcile or request a fresh sign-in instead.
4. Cancel work on abort, selection changes, revocation or teardown. Discard old handles and plaintext immediately. Revocation cannot recall plaintext already read.

## Diagnose without reading secrets

- **Missing service:** Check that Vault and Environment mounted at the expected scope and that host and plugin versions expose the same contract. A missing projection is not proof of missing credentials.
- **Denied caller:** Own-namespace access is automatic for plugins from an admitted source, including after a rebuild or restart. Check the package identity, canonical source, workspace trust and service availability. Do not edit trust files or request build approval. Cross-plugin access requires separate owner approval and is not exposed by this storage interface.
- **Locked vault:** If storage is present but the encryption key is unavailable, have the owner unlock the host keyring or restore authorized access to the existing key. Never delete, replace or display the key or reset records to test access.
- **Absent record:** Only after a successful authorized lookup reports absence, check the selected environment and account. Use the plugin's Settings flow for sign-in, not a chat message.

Report only the failing stage, scope and non-secret status. Verify fixes with synthetic records and a mocked provider.
