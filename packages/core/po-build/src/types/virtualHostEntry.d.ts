/**
 * The module `poHostPlugin` serves. Its shapes depend on the target, so a consumer narrows them by augmenting
 * `PoHostEntry`, for example:
 *
 *   declare module 'virtual:po-host-entry' {
 *     interface PoHostEntry {
 *       HostPlatformLive: Layer.Layer<HostServices>;
 *       makeHostRuntime: (options?: NodePlatformOptions) => ManagedRuntime.ManagedRuntime<HostServices, never>;
 *     }
 *   }
 */
declare module 'virtual:po-host-entry' {
  export interface PoHostEntry {}
  type Member<Key extends string, Fallback> = PoHostEntry extends { readonly [K in Key]: infer Value } ? Value : Fallback;
  export const HostPlatformLive: Member<'HostPlatformLive', unknown>;
  export const makeHostRuntime: Member<'makeHostRuntime', (options?: unknown) => unknown>;
  export { HostPlatformLive as default };
}
