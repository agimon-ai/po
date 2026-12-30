/**
 * A signed description of cockpit assets for an independently trusted verifier.
 *
 * A manifest does not let a browser SPA defend itself against the server or TLS
 * edge that supplied its executable code. Consumers need a separately trusted
 * bootstrap and key before these signatures become a delivery guarantee.
 */

export const BUNDLE_MANIFEST_ROUTE = '/bundle-manifest.json';
export const BUNDLE_MANIFEST_VERSION = 2;

/**
 * Which asset shape a manifest must have. A web bundle always serves `/index.html`; a native bundle is
 * one or more top-level `.js` modules and never serves `/index.html`.
 */
export type BundleProfile = 'web' | 'native';
export const WEB_ENTRY_PATH = '/index.html';
/** The single-module native layout older builds used; still a valid native module path. */
export const NATIVE_ENTRY_PATH = '/composition.js';
export const NATIVE_ENTRY_CONTENT_TYPE = 'text/javascript';
/** Largest native module a sealed response can carry; each plugin module is checked on its own. */
export const NATIVE_COMPOSITION_MAX_BYTES = 4 * 1024 * 1024;
const NATIVE_MODULE_PATH = /^\/[A-Za-z0-9._-]+\.js$/u;
/** Domain-separation tag for an attestation. Starts with `p`, so it can never collide with a `2\n` manifest. */
export const ATTESTATION_TAG = /^po\/[a-z0-9-]+\/v[1-9][0-9]*$/u;

const SHA256 = /^[0-9a-f]{64}$/u;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const CONTENT_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u;

export interface BundleAsset {
  /** Normalized absolute URL path, without a query or fragment. */
  path: string;
  /** Lowercase hex SHA-256 of the served bytes. */
  sha256: string;
  byteLength: number;
  /** MIME type of the response, without parameters. */
  contentType: string;
}

export interface BundleManifest {
  version: typeof BUNDLE_MANIFEST_VERSION;
  /** Monotonically increasing persistent signer revision. */
  revision: number;
  /** Unix time in milliseconds. */
  builtAt: number;
  assets: BundleAsset[];
}

export interface SignedBundleManifest {
  manifest: BundleManifest;
  /** Base64url IEEE P1363 ECDSA P-256 signature over the canonical serialization. */
  signature: string;
  /** Base64url SPKI of the signing key. Trust must be established out of band. */
  publicKey: string;
}

function hasExactKeys(value: object, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function isSafeInteger(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function isSafeAssetPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || !value.startsWith('/')) return false;
  if (value.includes('\\') || value.includes('\0') || value.includes('?') || value.includes('#')) return false;
  if (/[^\x21-\x7e]/u.test(value) || value.includes('//') || /%(?![0-9a-f]{2})/iu.test(value)) return false;
  if (/%(?:2e|2f|5c)/iu.test(value)) return false;
  return value
    .split('/')
    .slice(1)
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** The exact bytes signed by Node and verified by WebCrypto. */
export function canonicalManifest(manifest: BundleManifest): string {
  const assets = [...manifest.assets].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const lines = assets.map(
    (asset) => `${asset.path}\0${asset.sha256}\0${String(asset.byteLength)}\0${asset.contentType}`,
  );
  return [String(manifest.version), String(manifest.revision), String(manifest.builtAt), ...lines].join('\n');
}

/**
 * The exact bytes of a tagged attestation: `UTF-8(tag + "\n" + JSON.stringify(fields))`. Fields are an
 * ordered list of strings, so both sides build the same bytes without relying on object key order.
 * Throws on a malformed tag or a non-string field.
 */
export function attestationBytes(tag: string, fields: readonly string[]): Uint8Array<ArrayBuffer> {
  if (!ATTESTATION_TAG.test(tag)) throw new Error(`invalid attestation tag: ${tag}`);
  if (!Array.isArray(fields) || !fields.every((field) => typeof field === 'string')) {
    throw new Error(`invalid attestation fields for ${tag}`);
  }
  return new TextEncoder().encode(`${tag}\n${JSON.stringify(fields)}`);
}

function matchesProfile(assets: readonly BundleAsset[], paths: ReadonlySet<string>, profile: BundleProfile): boolean {
  if (profile === 'web') return paths.has(WEB_ENTRY_PATH);
  if (profile !== 'native') return false;
  return assets.every(
    (entry) =>
      NATIVE_MODULE_PATH.test(entry.path) &&
      entry.contentType === NATIVE_ENTRY_CONTENT_TYPE &&
      entry.byteLength <= NATIVE_COMPOSITION_MAX_BYTES,
  );
}

export function isBundleManifest(value: unknown, profile: BundleProfile = 'web'): value is BundleManifest {
  if (typeof value !== 'object' || value === null) return false;
  if (!hasExactKeys(value, ['assets', 'builtAt', 'revision', 'version'])) return false;
  const candidate = value as Partial<BundleManifest>;
  if (candidate.version !== BUNDLE_MANIFEST_VERSION) return false;
  if (!isSafeInteger(candidate.revision, 1) || !isSafeInteger(candidate.builtAt, 0)) return false;
  if (!Array.isArray(candidate.assets) || candidate.assets.length === 0) return false;

  const paths = new Set<string>();
  for (const valueAsset of candidate.assets) {
    if (typeof valueAsset !== 'object' || valueAsset === null) return false;
    if (!hasExactKeys(valueAsset, ['byteLength', 'contentType', 'path', 'sha256'])) return false;
    const asset = valueAsset as Partial<BundleAsset>;
    if (!isSafeAssetPath(asset.path) || paths.has(asset.path)) return false;
    if (typeof asset.sha256 !== 'string' || !SHA256.test(asset.sha256)) return false;
    if (!isSafeInteger(asset.byteLength, 0)) return false;
    if (typeof asset.contentType !== 'string' || !CONTENT_TYPE.test(asset.contentType)) return false;
    paths.add(asset.path);
  }
  return matchesProfile(candidate.assets as BundleAsset[], paths, profile);
}

export function isSignedBundleManifest(value: unknown, profile: BundleProfile = 'web'): value is SignedBundleManifest {
  if (typeof value !== 'object' || value === null) return false;
  if (!hasExactKeys(value, ['manifest', 'publicKey', 'signature'])) return false;
  const candidate = value as Partial<SignedBundleManifest>;
  return (
    isBundleManifest(candidate.manifest, profile) &&
    typeof candidate.signature === 'string' &&
    candidate.signature.length === 86 &&
    BASE64URL.test(candidate.signature) &&
    typeof candidate.publicKey === 'string' &&
    candidate.publicKey.length <= 512 &&
    BASE64URL.test(candidate.publicKey)
  );
}

/** The recorded asset for one path, or undefined if the manifest does not cover it. */
export function assetFor(manifest: BundleManifest, path: string): BundleAsset | undefined {
  return manifest.assets.find((asset) => asset.path === path);
}

/** The recorded digest for one asset, or undefined if the manifest does not cover it. */
export function digestFor(manifest: BundleManifest, path: string): string | undefined {
  return assetFor(manifest, path)?.sha256;
}
