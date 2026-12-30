# @agimon-ai/po-provider

Po model provider contracts, split by where they can run.

| Subpath       | Runs on                                | Holds                                                                                                                          |
| ------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `.`           | everywhere, including Cloudflare       | gateway TypeBox schemas, JSON wire helpers, shared provider shapes, `PoModelSettings`, `definePoProvider`, `ProviderError`     |
| `./wire`      | everywhere (Pi types only)             | the Pi-typed gateway codec: `createModelGatewayEncoder`, `createModelGatewayDecoder`, `failedAssistantMessage`                 |
| `./piRuntime` | Node only (builds Pi's `ModelRuntime`) | `./wire`, `registerSharedModelProviders`, `createHostProviderRuntime`, the pi-ai `createAssistantMessageEventStream` re-export |

The plan named the Node subpath `./pi`. Lint reserves `./pi` for retired Pi extension entries, so it is `./piRuntime`. The codec has its own `./wire` because po-core's `modelGatewayWire` must stay edge-portable.

## Pi/provider exports of `@agimon-ai/po-core`

How each of the 11 Pi/provider exports moved. po-core keeps every name as a forwarder until Release C.

| po-core export                      | Subpath          | Now owned by                                  | po-core runtime entry                                                       |
| ----------------------------------- | ---------------- | --------------------------------------------- | --------------------------------------------------------------------------- |
| `createModelGatewayEncoder`         | `./modelGateway` | `po-provider/wire`                            | `src/services/modelGatewayWire/index.ts` (forwarder)                        |
| `createModelGatewayDecoder`         | `./modelGateway` | `po-provider/wire`                            | `src/services/modelGatewayWire/index.ts` (forwarder)                        |
| `failedAssistantMessage`            | `./modelGateway` | `po-provider/wire`                            | `src/services/modelGatewayWire/index.ts` (forwarder)                        |
| `modelGatewayOptions`               | `./modelGateway` | `po-provider`                                 | `src/services/modelGatewayWire/index.ts` (forwarder)                        |
| `MODEL_GATEWAY_ERROR_EVENT`         | `./modelGateway` | `po-provider`                                 | `src/services/modelGatewayWire/index.ts` (forwarder)                        |
| `registerSharedModelProviders`      | `./modelGateway` | `po-provider/piRuntime`                       | `src/server/providerRuntime.ts` (forwarder)                                 |
| `createHostProviderRuntime`         | `./modelGateway` | po-core wrapper over `po-provider/piRuntime`  | `src/server/providerRuntime.ts` (keeps today's options)                     |
| `createHostModelRuntime`            | `./modelGateway` | po-core wrapper over `po-provider/piRuntime`  | `src/server/providerRuntime.ts` (adds ChatGPT auth and provider extensions) |
| `createAssistantMessageEventStream` | `./modelGateway` | pi-ai, re-exported by `po-provider/piRuntime` | `src/exports/modelGateway.ts` (direct pi-ai re-export)                      |
| `createNodeModelDependencies`       | `./modelGateway` | po-core (session dependencies, not moved)     | `src/services/nodeModelDependencies/index.ts`                               |

The shared provider shapes (`SharedModelCall`, `SharedModelEntry`, `SharedModelEvent`, `SharedModelProvider`) and the gateway schemas are types re-exported from `po-core/src/schemas/sharedModels.ts` and `schemas/modelGateway.ts`. `MODEL_GATEWAY_METHODS` and the gateway container, host and executor stay in po-core.

## Writing a provider

```ts
import { definePoProvider, ProviderError } from '@agimon-ai/po-provider';
import { Stream } from 'effect';

export const provider = definePoProvider({
  id: 'example',
  name: 'Example',
  models: [{ id: 'small', name: 'Small' }],
  stream: (call) => Stream.fail(new ProviderError({ message: `No backend for ${call.model}` })),
});
```

A provider stream ends at its first `done` or `error`. A failure reaches the session as one `error` event.
