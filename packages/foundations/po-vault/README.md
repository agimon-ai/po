# @agimon-ai/po-vault

Secret storage for Po: OAuth tokens, API keys, and sign-in sessions behind the host-scoped `po/vault` service.

## Device and account entries

The device vault stores AES-256-GCM rows in `<po home>/db/po.sqlite`, with a fresh IV and the namespace and key bound as associated data. Its 32-byte encryption key lives in the OS keyring (`ai.agimon.po-vault`) when available, otherwise in owner-only `<po home>/vault/key.bin`.

**File-key mode is obfuscation-grade:** someone who can read the Po home directory can read both key and database. `status().backend` reports `file`. Losing the device key clears existing device entries and requires signing in again.

When an account vault is bound, reads prefer a device entry and fall back to the signed-in account. Writes and deletes follow the existing holder; new names stay on the device. Signing in or out changes the fallback without restarting the host. A device entry can shadow an account entry. The service's lock serializes this host's processes, not all hosts using an account secret.

## Layered resolution

Session reads walk eight layers, highest first, and the first layer holding a key wins. Values are never merged.

| Rank | Owner                                                               | Environment                          |
| ---- | ------------------------------------------------------------------- | ------------------------------------ |
| 1, 2 | Agent profile (`po/vault-session-profile`, published by po-profile) | current, Default                     |
| 3, 4 | The person who started the session (cloud per-person partition)     | current (by stable env key), Default |
| 5, 6 | Workspace                                                           | current, Default                     |
| 7, 8 | Host (device over signed-in account, unchanged)                     | current, Default                     |

- With Default selected, the current-environment layers drop out. Owners the session lacks drop out.
- A mask (`{ $poVaultMask: 1 }`) hides a key from every lower layer. Only `mask()` writes it; plain writes reject it.
- Writes always name one layer. Session secret and MCP writes, staging and leases stay on host + current environment.
- Owner layers are stored as `@<p|u|w>-<digest>[_<env>]:<namespace>` rows in the same table, so there is no host DB migration and existing rows decrypt unchanged.
- **Fail closed:** a selected profile not yet verified, another person without a live `po/grant/v1` vault grant, or an unreachable cloud makes the read throw. It never falls through to workspace or host values.
- The signed-in person's user layer reads the cloud first and keeps a local read-through copy for offline reads; writes need the cloud. Other people's values are never written to disk.
- Any change of profile, person, workspace or environment during one operation raises `conflict`.

Plugins get their own namespace in every reachable layer through DI, with no prompts: `po/session-plugin-vault` (all layers) and `po/workspace-plugin-vault` (workspace and host). Both serve `PluginVault` with `get`, `list`, `layers` and `layer({ owner, environment })` (`mask`, `list`). `secrets` and `mcp.*` stay closed. A signed-in host binds `po/vault-member` for the per-person cloud partitions.

## Trust

In-process plugins can read any namespace. Encryption at rest does not isolate plugins or sessions from one another. The vault does not log secrets and has no agent tool or code-mode namespace. Settings and the composer's Secret picker provide human-facing storage controls.

## Input aliases

Profiles can explicitly bind `{{ secrets.PASSWORD }}` to `{ namespace, key, field? }` through `secrets.PASSWORD.vault`, with narrow `purposes` and `allowedOrigins` for browsers or `allowedTargets` for native input. Without `field`, the entry must be a nonempty string; with it, only an own string property is read. Templates cannot name arbitrary vault entries. Resolved values do not enter profile metadata or prompts.

Without a profile alias, the composer can save `secrets/<NAME>` as `{ value, purposes, allowedOrigins?, allowedTargets? }`. The profile runtime validates the same allowlists before resolving it. Explicit profile aliases take precedence. Replacing a structured composer secret with plain text makes it unusable until saved again through the composer.

Trusted surface adapters resolve aliases at the input boundary and protect captures and output. Arbitrary tool arguments are not globally templated. See the [profile guide](https://github.com/agimon-ai/po/blob/main/packages/foundations/po-profile/src/prompts/help-how-to-profile/SKILL.md).

## Consumer API

Declare the required contract so a host without the vault reports the missing dependency:

```ts
import { PO_VAULT_CONTRACT, PO_VAULT_SERVICE, type Vault } from '@agimon-ai/po-vault';

export default defineRoot(createMyRoot, { inject: [PO_VAULT_CONTRACT] });
// Inside the owning service injection:
const vault = context.get(PO_VAULT_SERVICE) as Vault;
const saved = await vault.put('notes', 'api-key', { value: 'example' });
await vault.put('notes', 'api-key', { value: 'replacement' }, { expectRevision: saved.revision });
```

`expectRevision` is compare-and-swap: a number requires that revision, `null` requires no entry, and omission means last write wins. A mismatch throws `VaultError('conflict')`.

`withLock(namespace, key, operation)` holds a renewable device lease and can span a token refresh. Lease loss aborts the operation's signal; writes still need revision checks.

Namespaces match `^[a-z][a-z0-9.-]{0,63}$`; keys are 1-512 characters without controls; values are JSON up to 64 KiB. Errors use fixed `unavailable`, `invalid`, or `conflict` codes without keys, values, or upstream causes.

For isolated tests, use `createMemoryVault` from `@agimon-ai/po-vault/testing`.

Requires Node.js 24 or newer.

## Verify

Run `pnpm test` from this package. Expect the lock test to serialize writers so no two start
from the same revision.
