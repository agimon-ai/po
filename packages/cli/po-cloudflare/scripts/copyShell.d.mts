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

export declare function copyWorkerResources(resourceRoot: string, out: string): void;

export declare function matchingComposition<T extends { contentRevisions: Record<string, string> }>(
  readWorker: () => string,
  readCurrent: () => Promise<T>,
  rebuild: () => Promise<void>,
): Promise<T>;
