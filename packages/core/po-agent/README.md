# @agimon-ai/po-agent

Po's portable agent and session runtime. It owns the session entry and document model, the agent harness, the database-agnostic `Storage` contract, `MemoryStorage`, the standard filesystem adapter, and the storage and environment conformance kits.

## Exports

- `@agimon-ai/po-agent`: session lifecycle (`createSession`, `createReadOnlySession`, `ROOT_CONVERSATION_ID`), entries (`UserEntry`, `AssistantEntry`, `SystemEntry`, `ToolResultEntry`, `CompactionEntry`, `ResetEntry`, `defineEntry`), documents (`defineDoc`, `defineDocFamily`, `definePluginDoc`, `definePluginDocFamily`, `chainDocMigrations`, `checkpointEvery`), the agent harness (`Harness`, `DEFAULT_HARNESS_IDENTITY`, `InboxDoc`, `ProviderDoc`, `UsageDoc`, `createRegistry`, `registryReader`), `MemoryStorage`, `AgentWake` / `HostTimer` / `DefaultHostTimerLive`, and conversation transport (`openConversationTransport`).
- `@agimon-ai/po-agent/env`: re-exports `@agimon-ai/po-contract/env` plus `createStandardFileSystem` and standard filesystem helpers.
- `@agimon-ai/po-agent/images` and `@agimon-ai/po-agent/images/cloudflare`: provider image fitting and resizing (`createImageFitter`, `createPhotonResizeImage`, `createCloudflarePhotonImages`).
- `@agimon-ai/po-agent/modelFallback`: model candidate resolution, thinking-level parsing, retryable failure classification, and `selectAvailableModel`.
- `@agimon-ai/po-agent/sessionFormat`: LLM message projection (`convertToLlm`, `humanInputProjection`, `piEntryRepresentation`, `projectDurableEntries`) and entry metadata filtering.
- `@agimon-ai/po-agent/sessionFiles`: `listSessionFiles`.
- `@agimon-ai/po-agent/tokenCount` and `@agimon-ai/po-agent/tokenEstimate`: `loadTokenCounter` and `estimateTokens`.
- `@agimon-ai/po-agent/testing`: storage and environment conformance kits (`registerStorageConformance`, `registerEnvConformance`, `createEnvConformance`), `commitWrites`, and storage benchmark helpers.

## Runtime boundary

This package is portable across Node and edge runtimes. Hosts select the concrete storage and environment bindings (for example `@agimon-ai/po-persist` with `@agimon-ai/po-host-node` on Node, or `@agimon-ai/po-cloudflare-kit` on Cloudflare Workers).

## Development

```bash
pnpm --filter @agimon-ai/po-agent build
pnpm --filter @agimon-ai/po-agent test
pnpm --filter @agimon-ai/po-agent typecheck
pnpm --filter @agimon-ai/po-agent lint
```

## License

MIT
