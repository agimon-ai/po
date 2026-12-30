/** The runtime a host build composes its platform for. */
export type PoHostTarget = 'node' | 'cloudflare';

export interface PoHostPluginOptions {
  readonly target: PoHostTarget;
  /** Module that exports the platform base layer: `createNodePlatformBaseLayer` (node) or `CloudflarePlatformLive` (cloudflare). */
  readonly platformModule?: string;
  /** Service name to a module exporting a `Live` layer that replaces that service. `Protocol` replaces the transport. */
  readonly overrides?: Readonly<Record<string, string>>;
  /** Adds `PoTransportLive` once on top of the platform. Defaults to true. */
  readonly transport?: boolean;
  /** A real file in the consuming package that generated bare imports resolve from. */
  readonly resolutionAnchor?: string;
}

export type PoHostConfig = PoHostPluginOptions & {
  readonly entry: string;
  readonly outDir?: string;
  /** Extra tsdown options. `entry`, `outDir` and the host plugins always come from this config. */
  readonly tsdown?: Readonly<Record<string, unknown>> & { readonly plugins?: readonly unknown[] };
};
