// Types for tests, which import the build script directly.
import type { SignedBundleManifest } from '@agimon-ai/po-web-security';

export declare const MANIFEST_FILE: string;
export declare function signingKeyFrom(env: Record<string, string | undefined>): string | undefined;
export declare function revisionFrom(env: Record<string, string | undefined>, now?: number): number;
export declare function signShell(assetsDir: string, privateKeyPem: string, revision: number): SignedBundleManifest;
