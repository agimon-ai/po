# @agimon-ai/po-audit-trail

Reference-only audit trail and authorized agent inquiry hints for Po.

## Overview

`@agimon-ai/po-audit-trail` is the foundation package that owns compact, partitioned audit history storage, verified actor attribution, resource provider registration, retention, session purge, live contact hints, and read-only code-mode inquiry (`auditTrail`).

Reading audit history never grants access to a resource, session, or communication channel. Store compact references only; never file contents, diffs, snapshots, messages, workbook cells, canvas payloads, Calendar bodies, credentials, or absolute host paths.

## Core Contracts

The optional service contracts live in `@agimon-ai/po-core/serverPlugin` and are re-exported from this package's root entry:

| Contract                                           | Scope     | Purpose                                                                                  |
| -------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| `PO_AUDIT_STORE_CONTRACT` (`po/audit-store`)       | `host`    | Persist and query compact, partitioned audit entries.                                    |
| `PO_AUDIT_RESOURCE_CONTRACT` (`po/audit-resource`) | `session` | Register resource providers by kind for canonicalization and current read-access checks. |
| `PO_AUDIT_TRAIL_CONTRACT` (`po/audit-trail`)       | `session` | Record committed mutations (`recordCommitted`) and query authorized history (`history`). |

Producers consume the optional core contracts rather than importing this foundation directly, so existing packages continue to boot when the audit service is absent.

## Storage and Lifecycle

- **Database:** Uses `@agimon-ai/po-db` with prefix `audit_trail` and both SQLite and PostgreSQL dialects.
- **Retention:** Defaults to 90 days (host-configurable) with bounded batch pruning.
- **Session Removal:** Preserves history during the resumable removal window; permanent purge deletes private session-artifact history and anonymizes identifying references on shared resources.
- **Node writes:** The host acknowledges admission to a 500-entry in-memory queue, not a database commit. It flushes up to 50 entries per transaction when full or after a 100 ms delay. At capacity producers wait for space. Explicit history and graceful shutdown drain admitted entries. A crash or failed shutdown can lose unflushed history. Previously staged rows are recovered on startup.
- **Editor hints:** The Node cache holds up to 512 keys, with at most 10 entries per workspace, Space, or artifact file. Hits stay local for up to 60 seconds. Concurrent misses share a bounded history read, including for empty results. Read access is checked live. Use explicit history for authoritative results.
- **Failure Handling:** Audit insert failures never fail or repeat an already committed save.

## Composition

- **Node:** Listed as a dependency of `@agimon-ai/po-cli` and registered in `FIXED_CORE_PACKAGES` and `CORE_PACKAGE_ENTRIES`.
- **Cloudflare:** Shared-authority adapters are composed in `@agimon-ai/po-cloudflare`.

## Scripts

```bash
pnpm --filter @agimon-ai/po-audit-trail build
pnpm --filter @agimon-ai/po-audit-trail typecheck
pnpm --filter @agimon-ai/po-audit-trail lint
pnpm --filter @agimon-ai/po-audit-trail test
```
