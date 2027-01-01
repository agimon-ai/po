# Reference: Persistence and Migration Ownership

Generated deterministically from `drizzle/migrations.lock.json` manifests checked by `pnpm db:check`. Do not edit by hand.

Declare Drizzle schemas in host `src/extensions/(backend)/model/*.server.ts` entries. Package builds generate SQL and snapshots for SQLite and PostgreSQL. Review and commit `drizzle/` together with schema changes. Never edit shipped revisions.

Total migration lock owners: **21**

| Owner Package | Lock Path | Dialects |
| --- | --- | --- |
| `@agimon-ai/po-task` | `layers/agent/po-task/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-user-feedback` | `layers/agent/po-user-feedback/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-calendar` | `layers/automation/po-calendar/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-workflow` | `layers/automation/po-workflow/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-ios` | `layers/dev/po-ios/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-cli` | `packages/cli/po-cli/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-log` | `packages/default/po-log/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-approval` | `packages/foundations/po-approval/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-audit-trail` | `packages/foundations/po-audit-trail/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-blocker` | `packages/foundations/po-blocker/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-environment` | `packages/foundations/po-environment/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-federation` | `packages/foundations/po-federation/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-home` | `packages/foundations/po-home/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-intelligence` | `packages/foundations/po-intelligence/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-network` | `packages/foundations/po-network/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-profile` | `packages/foundations/po-profile/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-registry` | `packages/foundations/po-registry/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-session-mcp` | `packages/foundations/po-session-mcp/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-vault` | `packages/foundations/po-vault/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-wake` | `packages/foundations/po-wake/drizzle/migrations.lock.json` | `postgres, sqlite` |
| `@agimon-ai/po-help` | `packages/modes/po-help/drizzle/migrations.lock.json` | `postgres, sqlite` |
