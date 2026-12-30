# @agimon-ai/po-intelligence

Foundation package for plugin-contributed proactive intelligence, bounded steering packets, and organization, workspace, and position objectives in Po.

## Services and skills

**Session scope**

- `po/intelligence`: generation-bound registry for plugin-contributed proactive intelligence.
- `po/intelligence-engine`: collects bounded steering packets, revalidates evidence references, and inspects admitted opaque-handle evidence.
- `po/objective-evaluation`: reads cached objective evaluation status, unmet gaps, and invalidation notifications for the session.

**Host scope**

- `po/intelligence-host-limiter`: shares the host-scoped intelligence collection concurrency budget across sessions.
- `po/objective-registry`: tracks host-owned representative trusted assistant designation by workspace and session.
- `po/objective-book`: read-only access to objectives of the organization, workspaces, and positions along with their measured numbers.
- `po/measurement-source`: registers sources of measured numbers for objectives, with host-owner approval per shared metric.
- `po/position-results`: reads the objective, measured number, and health of each org chart position for the host owner.

**Code-mode skills**

- `codemode-how-to-intelligence`: read-only discovery of contributors and admitted steering packet metadata.
- `codemode-how-to-objectives`: read applied objectives, check evidence gaps, and record self-reported contributions for a designated trusted assistant.
- `codemode-how-to-objective-admin`: configure objectives and ownership rules in Help mode with host-owner approval.

## Exports

- `@agimon-ai/po-intelligence`: authority policies and pre-inference barriers, contributor registry (`createContributorRegistry`), collection circuit breaker and cursor store, correlation/suppression/ranking/revalidation interfaces, steering packet cache, intelligence engine (`createIntelligenceEngine`), codemode namespace, and telemetry.
- `@agimon-ai/po-intelligence/objectiveEvaluation`: objective evaluation service, gap derivation, objective receipt index, and profile/registry helpers.
- `@agimon-ai/po-intelligence/apiContracts`: HTTP API contracts for intelligence and objectives routes.
- `@agimon-ai/po-intelligence/extensions/server`, `./extensions/web`, `./extensions/native`: Po server, web, and native extension entries, including the unified objective book and operational graph migrations for SQLite and PostgreSQL.
- `@agimon-ai/po-intelligence/locales/vi.json` and `./locales/zh-CN.json`: localized UI strings.

## Development

```bash
pnpm --filter @agimon-ai/po-intelligence build
pnpm --filter @agimon-ai/po-intelligence test
pnpm --filter @agimon-ai/po-intelligence typecheck
pnpm --filter @agimon-ai/po-intelligence lint
```

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
