import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { NodePlatformLive } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';

export const asyncContext = Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive));
export const hostCrypto = Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive));
