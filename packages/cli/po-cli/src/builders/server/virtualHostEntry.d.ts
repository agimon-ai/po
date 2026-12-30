import type {} from '@agimon-ai/po-build/rolldown';
import { type createNodePlatformLayer, type NodePlatformOptions } from '../../bin/hostBootstrap';
import type { Layer, ManagedRuntime } from 'effect';

type NodeHostServices = Layer.Success<ReturnType<typeof createNodePlatformLayer>>;

declare module 'virtual:po-host-entry' {
  interface PoHostEntry {
    HostPlatformLive: Layer.Layer<NodeHostServices>;
    makeHostRuntime: (options?: NodePlatformOptions) => ManagedRuntime.ManagedRuntime<NodeHostServices, never>;
  }
}
