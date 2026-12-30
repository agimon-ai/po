import { createHash, createPrivateKey, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  BUNDLE_MANIFEST_VERSION,
  type BundleAsset,
  type BundleManifest,
  type BundleProfile,
  type SignedBundleManifest,
  attestationBytes,
  canonicalManifest,
  isBundleManifest,
} from '@agimon-ai/po-web-security';
import { type BundleSigner, publicKeyOf as derivePublicKey } from '@agimon-ai/po-web-security/node';

import { NodeWebSecurityCryptoLive } from '../nodeHostCrypto';

export { type BundleSigner };

/** Re-derives the public key from a stored private key using the Node `WebSecurityCrypto` layer. */
export function publicKeyOf(privateKeyPem: string): string {
  return derivePublicKey(privateKeyPem, NodeWebSecurityCryptoLive);
}

const SIGNING_FILE = 'signing.json';
const LOCK_FILE = 'signing.lock';
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const CURVE = 'prime256v1';
const SIGN_ALGORITHM = 'sha256';
const PROFILES: readonly BundleProfile[] = ['web', 'native'];
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css',
  '.gif': 'image/gif',
  '.html': 'text/html',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.mjs': 'text/javascript',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export interface DurablePublicationRecord {
  readonly compositionId: string;
  readonly profile: BundleProfile;
  readonly revision: number;
  readonly assetsDir: string;
  readonly signed: SignedBundleManifest;
  readonly stateRevisionAtCommit: number;
}

interface StoredState {
  privateKey: string;
  publicKey: string;
  revision: number;
  currentPublications?: Record<string, DurablePublicationRecord>;
}

function ensureStateDirectory(stateDir: string): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: DIRECTORY_MODE });
  const stat = fs.lstatSync(stateDir);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error(`bundle signing state is not a directory: ${stateDir}`);
  fs.chmodSync(stateDir, DIRECTORY_MODE);
}

function withStateLock<T>(stateDir: string, operation: () => T): T {
  ensureStateDirectory(stateDir);
  const lockPath = path.join(stateDir, LOCK_FILE);
  if (!fs.existsSync(lockPath)) {
    const temporary = path.join(stateDir, `.${LOCK_FILE}.${process.pid}.${randomBytes(8).toString('hex')}`);
    fs.closeSync(fs.openSync(temporary, 'wx', FILE_MODE));
    try {
      const initial = new DatabaseSync(temporary);
      try {
        initial.exec('PRAGMA user_version = 1');
      } finally {
        initial.close();
      }
      // Publish a complete database, never an empty file another writer could mistake for a legacy lock.
      try {
        fs.linkSync(temporary, lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  if (!fs.lstatSync(lockPath).isFile()) throw new Error(`invalid bundle signing lock file: ${lockPath}`);
  const descriptor = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(descriptor).isFile()) throw new Error(`invalid bundle signing lock file: ${lockPath}`);
    const header = Buffer.alloc(16);
    fs.readSync(descriptor, header, 0, header.length, 0);
    if (header.toString() !== 'SQLite format 3\u0000') {
      // The old empty wx lock has no owner information. Never assume it is stale or unlink a live writer's lock.
      throw new Error(
        `legacy or invalid bundle signing state lock: ${lockPath}; stop all Po servers and inspect the lock before manual recovery`,
      );
    }
    fs.fchmodSync(descriptor, FILE_MODE);
    const database = new DatabaseSync(lockPath, { timeout: 5000 });
    try {
      // The kernel releases this lock even on SIGKILL. Keep its inode so concurrent writers share one lock.
      database.exec('BEGIN EXCLUSIVE');
      return operation();
    } finally {
      database.close();
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

function atomicWriteState(stateDir: string, state: StoredState): void {
  const destination = path.join(stateDir, SIGNING_FILE);
  const temporary = path.join(stateDir, `.${SIGNING_FILE}.${process.pid}.${randomBytes(8).toString('hex')}`);
  const descriptor = fs.openSync(temporary, 'wx', FILE_MODE);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(state, undefined, 2)}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    fs.renameSync(temporary, destination);
    fs.chmodSync(destination, FILE_MODE);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function isDurablePublicationRecord(value: unknown): value is DurablePublicationRecord {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<DurablePublicationRecord>;
  return (
    typeof candidate.compositionId === 'string' &&
    (candidate.profile === 'web' || candidate.profile === 'native') &&
    typeof candidate.revision === 'number' &&
    Number.isSafeInteger(candidate.revision) &&
    candidate.revision > 0 &&
    typeof candidate.assetsDir === 'string' &&
    candidate.assetsDir.length > 0 &&
    typeof candidate.stateRevisionAtCommit === 'number' &&
    Number.isSafeInteger(candidate.stateRevisionAtCommit) &&
    candidate.stateRevisionAtCommit >= candidate.revision &&
    typeof candidate.signed === 'object' &&
    candidate.signed !== null &&
    typeof candidate.signed.signature === 'string' &&
    typeof candidate.signed.publicKey === 'string' &&
    isBundleManifest(candidate.signed.manifest, candidate.profile)
  );
}

function parseCurrentPublications(value: unknown): Record<string, DurablePublicationRecord> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, DurablePublicationRecord> = {};
  for (const [slot, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isDurablePublicationRecord(entry)) out[slot] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseState(value: unknown, keyPath: string): StoredState {
  if (typeof value !== 'object' || value === null) throw new Error(`invalid bundle signing state: ${keyPath}`);
  const candidate = value as Partial<StoredState>;
  if (typeof candidate.privateKey !== 'string' || typeof candidate.publicKey !== 'string') {
    throw new Error(`invalid bundle signing state: ${keyPath}`);
  }
  const revision = candidate.revision === undefined ? 0 : candidate.revision;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error(`invalid bundle signing revision: ${keyPath}`);
  let derived: string;
  try {
    derived = publicKeyOf(candidate.privateKey);
  } catch {
    throw new Error(`invalid bundle signing private key: ${keyPath}`);
  }
  if (derived !== candidate.publicKey) throw new Error(`bundle signing keys do not match: ${keyPath}`);
  const currentPublications = parseCurrentPublications(candidate.currentPublications);
  return {
    privateKey: candidate.privateKey,
    publicKey: candidate.publicKey,
    revision,
    ...(currentPublications === undefined ? {} : { currentPublications }),
  };
}

function loadOrCreateState(stateDir: string): StoredState {
  return withStateLock(stateDir, () => {
    const keyPath = path.join(stateDir, SIGNING_FILE);
    try {
      const stat = fs.lstatSync(keyPath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`invalid bundle signing state file: ${keyPath}`);
      const parsed: unknown = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
      const state = parseState(parsed, keyPath);
      fs.chmodSync(keyPath, FILE_MODE);
      if ((parsed as Partial<StoredState>).revision === undefined) atomicWriteState(stateDir, state);
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const pair = generateKeyPairSync('ec', {
      namedCurve: CURVE,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'der' },
    });
    const state: StoredState = {
      privateKey: pair.privateKey,
      publicKey: Buffer.from(pair.publicKey).toString('base64url'),
      revision: 0,
    };
    atomicWriteState(stateDir, state);
    return state;
  });
}

function reserveRevision(stateDir: string, expectedPublicKey: string): number {
  return withStateLock(stateDir, () => {
    const keyPath = path.join(stateDir, SIGNING_FILE);
    const state = parseState(JSON.parse(fs.readFileSync(keyPath, 'utf8')) as unknown, keyPath);
    if (state.publicKey !== expectedPublicKey)
      throw new Error('bundle signing key changed while the signer was active');
    if (state.revision === Number.MAX_SAFE_INTEGER) throw new Error('bundle signing revision is exhausted');
    const next = { ...state, revision: state.revision + 1 };
    atomicWriteState(stateDir, next);
    return next.revision;
  });
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/** Every servable regular file under the asset root, as browser paths. */
function walk(root: string, current: string, into: BundleAsset[]): void {
  const entries = fs.readdirSync(current, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(current, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`refusing to sign symbolic link: ${full}`);
    if (stat.isDirectory()) {
      walk(root, full, into);
      continue;
    }
    if (!stat.isFile()) throw new Error(`refusing to omit unsupported asset: ${full}`);
    if (path.extname(entry.name) === '.map') continue;
    const bytes = fs.readFileSync(full);
    into.push({
      path: `/${path
        .relative(root, full)
        .split(path.sep)
        .map((segment) => encodeURIComponent(segment))
        .join('/')}`,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.byteLength,
      contentType: contentTypeFor(full),
    });
  }
}

function verifySnapshotCompleteness(durableRoot: string, assetsDir: string, manifest: BundleManifest): boolean {
  try {
    const resolvedRoot = path.resolve(durableRoot);
    const resolvedAssets = path.resolve(assetsDir);
    if (!resolvedAssets.startsWith(`${resolvedRoot}${path.sep}`)) return false;
    const dirStat = fs.lstatSync(resolvedAssets);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
    for (const asset of manifest.assets) {
      const target = path.resolve(resolvedAssets, ...asset.path.slice(1).split('/').map(decodeURIComponent));
      if (!target.startsWith(`${resolvedAssets}${path.sep}`) || target.includes('\0')) return false;
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== asset.byteLength) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Adopts the authoritative current durable publication for `slotKey` if and only if
 * signer identity, composition key, profile, counter parity (no legacy counter advance),
 * and snapshot containment/completeness all match. Never revives historical A after A -> B -> A.
 */
export function adoptCurrentPublication(
  stateDir: string,
  expectedPublicKey: string,
  slotKey: string,
  compositionId: string,
  profile: BundleProfile,
  durableRoot: string,
): { signed: SignedBundleManifest; assetsDir: string } | undefined {
  return withStateLock(stateDir, () => {
    const keyPath = path.join(stateDir, SIGNING_FILE);
    if (!fs.existsSync(keyPath)) return undefined;
    const state = parseState(JSON.parse(fs.readFileSync(keyPath, 'utf8')) as unknown, keyPath);
    if (state.publicKey !== expectedPublicKey) return undefined;
    const current = state.currentPublications;
    if (current === undefined) return undefined;
    const maxCommitRev = Math.max(0, ...Object.values(current).map((entry) => entry.stateRevisionAtCommit));
    // A legacy or rollback writer advanced the counter without updating currentPublications: refuse adoption.
    if (state.revision > maxCommitRev) return undefined;
    const record = current[slotKey];
    if (
      record === undefined ||
      record.compositionId !== compositionId ||
      record.profile !== profile ||
      record.signed.publicKey !== expectedPublicKey ||
      record.signed.manifest.revision !== record.revision
    ) {
      return undefined;
    }
    if (!verifySnapshotCompleteness(durableRoot, record.assetsDir, record.signed.manifest)) return undefined;
    return { signed: record.signed, assetsDir: record.assetsDir };
  });
}

/**
 * Atomically commits the authoritative current publication pointer under the signing lock,
 * returning any replaced durable snapshot directory path so the caller can reclaim it once unreferenced.
 */
export function commitCurrentPublication(
  stateDir: string,
  expectedPublicKey: string,
  slotKey: string,
  record: Omit<DurablePublicationRecord, 'stateRevisionAtCommit'>,
): { replacedAssetsDir?: string } {
  return withStateLock(stateDir, () => {
    const keyPath = path.join(stateDir, SIGNING_FILE);
    const state = parseState(JSON.parse(fs.readFileSync(keyPath, 'utf8')) as unknown, keyPath);
    if (state.publicKey !== expectedPublicKey) {
      throw new Error('bundle signing key changed while committing durable publication');
    }
    if (record.signed.publicKey !== expectedPublicKey || record.signed.manifest.revision !== record.revision) {
      throw new Error('durable publication record does not match expected signer or revision');
    }
    const previous = state.currentPublications?.[slotKey];
    const nextCurrent: Record<string, DurablePublicationRecord> = {
      ...state.currentPublications,
      [slotKey]: { ...record, stateRevisionAtCommit: state.revision },
    };
    atomicWriteState(stateDir, { ...state, currentPublications: nextCurrent });
    return previous !== undefined && previous.assetsDir !== record.assetsDir
      ? { replacedAssetsDir: previous.assetsDir }
      : {};
  });
}

export function createBundleSigner(stateDir: string, _onNotice: (message: string) => void = () => {}): BundleSigner {
  const key = loadOrCreateState(stateDir);
  const privateKey = createPrivateKey(key.privateKey);
  const cache = new Map<string, SignedBundleManifest | undefined>();
  const cacheKeyOf = (assetsDir: string, profile: BundleProfile): string => `${profile}:${path.resolve(assetsDir)}`;

  const signFresh = (assetsDir: string, profile: BundleProfile): SignedBundleManifest | undefined => {
    const rootStat = fs.lstatSync(assetsDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error(`refusing to sign an unsafe asset root: ${assetsDir}`);
    }
    const assets: BundleAsset[] = [];
    walk(assetsDir, assetsDir, assets);
    if (assets.length === 0) return undefined;
    assets.sort((left, right) => left.path.localeCompare(right.path));
    const manifest: BundleManifest = {
      version: BUNDLE_MANIFEST_VERSION,
      revision: reserveRevision(stateDir, key.publicKey),
      builtAt: Date.now(),
      assets,
    };
    if (!isBundleManifest(manifest, profile)) throw new Error(`refusing to sign an invalid ${profile} bundle manifest`);
    const signature = createSign(SIGN_ALGORITHM)
      .update(canonicalManifest(manifest))
      .sign({ key: privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64url');
    return { manifest, signature, publicKey: key.publicKey };
  };

  const sign = (assetsDir: string, profile: BundleProfile = 'web'): SignedBundleManifest | undefined => {
    const cacheKey = cacheKeyOf(assetsDir, profile);
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const signed = signFresh(path.resolve(assetsDir), profile);
    cache.set(cacheKey, signed);
    return signed;
  };

  return {
    publicKey: () => key.publicKey,
    sign,
    refresh(assetsDir, profile = 'web') {
      cache.delete(cacheKeyOf(assetsDir, profile));
      return sign(assetsDir, profile);
    },
    invalidate(assetsDir) {
      if (assetsDir === undefined) {
        cache.clear();
        return;
      }
      for (const profile of PROFILES) cache.delete(cacheKeyOf(assetsDir, profile));
    },
    attest(tag, fields) {
      return createSign(SIGN_ALGORITHM)
        .update(attestationBytes(tag, fields))
        .sign({ key: privateKey, dsaEncoding: 'ieee-p1363' })
        .toString('base64url');
    },
  };
}
