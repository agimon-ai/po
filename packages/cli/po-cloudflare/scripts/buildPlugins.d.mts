// Types for tests, which import the build script directly.
import type { GlobalWebBuild } from '@agimon-ai/po-contract/webCompositions';

export interface StaticComposition {
  id: string;
  scope: 'host' | 'workspace' | 'session';
  revision: number;
  manifestUrl: string;
  rawAssetBaseUrl: string;
  verifiedAssetBaseUrl: string;
  pluginEntries: [string, string][];
  assetPaths: string[];
  stylePaths: string[];
  channels: string[];
  plugins: string[];
  slotOwnership?: Record<
    string,
    {
      packageName: string;
      assetPaths: string[];
      stylePaths: string[];
      channels: string[];
    }
  >;
}

export declare const PLUGINS_PATH: string;
export declare const COMPOSITIONS_FILE: string;
export declare function staticCompositions(
  build: Pick<GlobalWebBuild, 'plugins' | 'pluginStyles' | 'baseStyle'>,
  channels: Iterable<string>,
  manifests?: ReadonlyMap<string, { name: string; poWeb?: { channels?: string[] } }>,
): Record<'host' | 'workspace' | 'session', StaticComposition>;
export declare function buildPlugins(options: {
  webRoot: string;
  bundleModule: string;
  packageRoots: readonly string[];
  target: string;
}): Promise<string[]>;
