// Signs the copied po-web shell with a stable release key, so a self-host browser can pin it through
// /pair#s=<key>&r=<revision> and the PWA service worker serves only verified bytes. Build-time only: the
// Worker never holds the private key, it serves the signed manifest and the raw asset bytes.
// Reuses po-web-security's createBundleSigner (the local hub's signer) over a throwaway state directory.
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBundleSigner, publicKeyOf } from '@agimon-ai/po-host-node/bundleSigner';

/** The verifier is ECDSA P-256 (WebCrypto), the curve createBundleSigner generates. */
const CURVE = 'prime256v1';
export const MANIFEST_FILE = 'bundle-manifest.json';

/**
 * The private key from `PO_BUNDLE_SIGNING_KEY` (PKCS#8 PEM text) or `PO_BUNDLE_SIGNING_KEY_FILE` (a PEM file, or
 * a Po `signing.json` holding `privateKey`). Undefined when neither is set.
 */
export function signingKeyFrom(env) {
  let pem = env.PO_BUNDLE_SIGNING_KEY;
  if (!pem && env.PO_BUNDLE_SIGNING_KEY_FILE) {
    const text = readFileSync(env.PO_BUNDLE_SIGNING_KEY_FILE, 'utf8');
    pem = text.trimStart().startsWith('{') ? JSON.parse(text).privateKey : text;
  }
  if (!pem) return undefined;
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== CURVE)
    throw new Error('The bundle signing key must be an EC P-256 (prime256v1) private key.');
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}

/** `PO_BUNDLE_REVISION`, else the build time in seconds, so each release outranks the one a browser pinned. */
export function revisionFrom(env, now = Date.now()) {
  if (env.PO_BUNDLE_REVISION === undefined || env.PO_BUNDLE_REVISION === '') return Math.floor(now / 1000);
  const revision = Number(env.PO_BUNDLE_REVISION);
  if (!Number.isSafeInteger(revision) || revision < 1)
    throw new Error('PO_BUNDLE_REVISION must be a positive integer.');
  return revision;
}

/** Signs every file under `assetsDir` as a web bundle at `revision` and writes `bundle-manifest.json` beside them. */
export function signShell(assetsDir, privateKeyPem, revision) {
  const state = mkdtempSync(join(tmpdir(), 'po-bundle-signing-'));
  try {
    // createBundleSigner reserves revision + 1 from its state, so the stored floor is one below the target.
    writeFileSync(
      join(state, 'signing.json'),
      JSON.stringify({ privateKey: privateKeyPem, publicKey: publicKeyOf(privateKeyPem), revision: revision - 1 }),
      { mode: 0o600 },
    );
    const signed = createBundleSigner(state).sign(assetsDir, 'web');
    if (signed === undefined) throw new Error(`Nothing to sign in ${assetsDir}.`);
    writeFileSync(join(assetsDir, MANIFEST_FILE), JSON.stringify(signed));
    return signed;
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}
