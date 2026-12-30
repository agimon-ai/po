import type {} from '@agimon-ai/po-build/rolldown';
import type { Protocol } from '@agimon-ai/po-contract';
import type { Layer, ManagedRuntime } from 'effect';

import type { CloudflarePlatformLive, DurableObjectPlatformOptions } from './platform';

type CloudflareHostServices = Layer.Success<ReturnType<typeof CloudflarePlatformLive>> | Protocol;

declare module 'virtual:po-host-entry' {
  interface PoHostEntry {
    HostPlatformLive: (options: DurableObjectPlatformOptions) => Layer.Layer<CloudflareHostServices>;
    makeHostRuntime: (options: DurableObjectPlatformOptions) => ManagedRuntime.ManagedRuntime<CloudflareHostServices, never>;
  }
}
