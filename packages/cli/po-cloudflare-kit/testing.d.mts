import type { Rolldown } from 'tsdown';
export declare const CLOUD_MODES: readonly ['bearer', 'signed-in', 'hosted'];
export declare function cloudParityInventory(
  mode: (typeof CLOUD_MODES)[number],
): Array<{ packageName: string; present: boolean; mounted: boolean; tests: string[] }>;
interface Composition {
  webPackages: string[];
  serverPackages: string[];
  contentRevisions: Record<string, string>;
}
export declare function buildComposition(selectionFile?: string): Promise<Composition>;
export declare function verifyCompositionManifest(assets: string, composition: Composition, digest?: string): string;
export declare function writeCompositionManifest(assets: string, composition: Composition): void;
export declare function edgeInputOptions(
  composed: readonly string[],
  localeAssets?: Map<string, string>,
): { plugins: Rolldown.Plugin[]; inputOptions: Rolldown.InputOptions };
// Types for tests, which import the build script directly.
import type { SignedBundleManifest } from '@agimon-ai/po-web-security';

export declare const SELF_HOST_META: string;
export declare function copyShell(options: {
  web: string;
  out: string;
  signingKey: string | undefined;
  revision: number;
  plugins?: string;
}): SignedBundleManifest | undefined;
