import fs from 'node:fs';
import asyncFs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { getOrThrow, type FileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { resolvePoLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { BundleProfile, SignedBundleManifest } from '@agimon-ai/po-web-security';
import type { BundleSigner } from '@agimon-ai/po-web-security/node';
import { Deferred, Effect, Exit } from 'effect';

import { ForwardedError } from '../../dataTypes/hostErrors';
import { adoptCurrentPublication, commitCurrentPublication, createBundleSigner } from '../bundleSigner';
import { nodeEnvironment } from '../nodePlatform/sync';

const PUBLICATION_PREFIX = 'plugin-publications-';
const DURABLE_PUBLICATIONS_DIR = 'durable-publications';
const OWNER_FILE = 'owner.json';
const HOUR_MS = 60 * 60 * 1000;
const UNOWNED_MAX_AGE_MS = 24 * HOUR_MS;
const MAX_WORKERS = 2;
const MAX_QUEUED = 32;
const OWNER_MAX_BYTES = 4096;

async function readBoundedOwnerFile(fileSystem: FileSystem, filePath: string): Promise<Uint8Array> {
  const reader = getOrThrow(await fileSystem.openBinaryReader(filePath, {}, BACKGROUND_CONTEXT));
  try {
    const info = getOrThrow(await reader.info(BACKGROUND_CONTEXT));
    if (info.size > OWNER_MAX_BYTES) throw new Error(`File exceeds read limit: ${filePath}`);
    const data = getOrThrow(await reader.read(0, info.size, BACKGROUND_CONTEXT));
    const after = getOrThrow(await reader.info(BACKGROUND_CONTEXT));
    if (after.size > OWNER_MAX_BYTES) throw new Error(`File exceeds read limit: ${filePath}`);
    if (data.length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs)
      throw new Error(`File changed during access: ${filePath}`);
    return data;
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

export interface PublicationOwner {
  pid: number;
  startedAt: number;
}

/** Reclaims only old publication roots, never a live owner's assets or symlink targets. */
export async function reapAbandonedPublications(
  fileSystem: FileSystem,
  dir: string,
  isAlive: (pid: number) => boolean,
): Promise<void> {
  const listed = await fileSystem.listDir(dir, BACKGROUND_CONTEXT);
  if (!listed.ok && listed.error.code === 'not_found') return;
  const now = Date.now();
  for (const entry of getOrThrow(listed)) {
    if (entry.kind !== 'directory' || !entry.name.startsWith(PUBLICATION_PREFIX)) continue;
    const ownerPath = path.join(entry.path, OWNER_FILE);
    const info = await fileSystem.fileInfo(ownerPath, BACKGROUND_CONTEXT);
    let owner: PublicationOwner | undefined;
    if (info.ok) {
      if (info.value.kind !== 'file') continue;
      let text: Uint8Array;
      try {
        text = await readBoundedOwnerFile(fileSystem, ownerPath);
      } catch {
        continue; // Unreadable or oversized ownership is not evidence of abandonment.
      }
      try {
        const value: unknown = JSON.parse(Buffer.from(text).toString('utf8'));
        if (
          typeof value === 'object' &&
          value !== null &&
          'pid' in value &&
          typeof value.pid === 'number' &&
          Number.isSafeInteger(value.pid) &&
          value.pid > 0 &&
          'startedAt' in value &&
          typeof value.startedAt === 'number' &&
          Number.isFinite(value.startedAt) &&
          value.startedAt > 0
        )
          owner = { pid: value.pid, startedAt: value.startedAt };
      } catch {
        // Torn or legacy metadata uses the conservative unowned age threshold.
      }
    } else if (info.error.code !== 'not_found') continue;
    if (owner === undefined) {
      if (now - entry.mtimeMs <= UNOWNED_MAX_AGE_MS) continue;
    } else if (now - owner.startedAt <= HOUR_MS || isAlive(owner.pid)) continue;
    getOrThrow(await fileSystem.remove(entry.path, { recursive: true, force: true }, BACKGROUND_CONTEXT));
  }
}

export interface PublishedBundle {
  signed: SignedBundleManifest;
  assetsDir: string;
}

export interface PluginBundlePublication {
  /** Signs under the given profile; a native publication is one top-level `.js` module per plugin. */
  prepare(
    compositionId: string,
    assetsDir: string,
    profile?: BundleProfile,
    slotKey?: string,
  ): Promise<PublishedBundle | undefined>;
  published(compositionId: string): PublishedBundle | undefined;
  get(compositionId: string, revision: number): PublishedBundle | undefined;
  publicKey(): string | undefined;
  /** Base64url P1363 signature over a tagged attestation with the publication key. Undefined without a signer. */
  attest(tag: string, fields: readonly string[]): string | undefined;
  release(compositionId: string): void;
  close(): Promise<void>;
}

/**
 * Signs synchronized plugin generations without replacing the stable shell publication.
 *
 * Publications are retained by the exact identity and revision advertised to pages, so
 * a concurrent sync cannot pair an old manifest with bytes from a new generation.
 */
export function createPluginBundlePublication(
  stateDir: string,
  onNotice: (message: string) => void = () => {},
  owner?: PublicationOwner,
  workerUrl = pathToFileURL(
    createRequire(typeof __filename === 'string' ? __filename : import.meta.url).resolve(
      '@agimon-ai/po-host-node/bundlePublicationWorker',
    ),
  ),
  minimumLogLevel?: PoLogLevel,
): PluginBundlePublication {
  let signer: BundleSigner | undefined;
  try {
    signer = createBundleSigner(stateDir, onNotice);
  } catch (error) {
    onNotice(`plugin compositions could not be signed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const byComposition = new Map<string, PublishedBundle>();
  const byRoute = new Map<string, PublishedBundle>();
  const durableDirs = new Set<string>();
  const env = nodeEnvironment();
  const durableEnabled = env.PO_DISABLE_DURABLE_PUBLICATION !== '1';
  const effectiveLogLevel: PoLogLevel = minimumLogLevel ?? resolvePoLogLevel({ env }).level;
  const durableRoot =
    signer === undefined || !durableEnabled ? undefined : path.join(stateDir, DURABLE_PUBLICATIONS_DIR);
  if (durableRoot !== undefined) {
    fs.mkdirSync(durableRoot, { recursive: true, mode: 0o700 });
  }
  const publicationRoot = signer === undefined ? undefined : fs.mkdtempSync(path.join(stateDir, PUBLICATION_PREFIX));
  if (publicationRoot !== undefined && owner !== undefined) {
    fs.writeFileSync(path.join(publicationRoot, OWNER_FILE), JSON.stringify(owner));
  }
  let closed = false;
  const routeKey = (compositionId: string, revision: number): string => `${compositionId}:${String(revision)}`;
  const pending = new Map<string, Promise<PublishedBundle | undefined>>();
  const workers = new Set<Worker>();
  // Insertion order gives FIFO admission; release can unlink a queued generation immediately.
  const queued = new Map<string, (start: boolean) => void>();
  const drain = () => {
    for (const [id, admit] of queued) {
      if (closed || workers.size >= MAX_WORKERS) break;
      queued.delete(id);
      admit(true);
    }
  };
  const prepare = (
    compositionId: string,
    assetsDir: string,
    profile: BundleProfile = 'web',
    slotKey?: string,
  ): Promise<PublishedBundle | undefined> => {
    if (closed) return Promise.resolve(undefined);
    const existing = byComposition.get(compositionId);
    if (existing !== undefined) return Promise.resolve(existing);
    const preparing = pending.get(compositionId);
    if (preparing !== undefined) return preparing;
    if (signer === undefined || publicationRoot === undefined) return Promise.resolve(undefined);
    // Clean-restart adoption: adopt authoritative current durable publication without spawning a worker.
    if (durableRoot !== undefined && slotKey !== undefined) {
      try {
        const adopted = adoptCurrentPublication(
          stateDir,
          signer.publicKey(),
          slotKey,
          compositionId,
          profile,
          durableRoot,
        );
        if (adopted !== undefined) {
          byComposition.set(compositionId, adopted);
          byRoute.set(routeKey(compositionId, adopted.signed.manifest.revision), adopted);
          durableDirs.add(adopted.assetsDir);
          return Promise.resolve(adopted);
        }
      } catch (error) {
        onNotice(
          `durable publication adoption skipped for '${slotKey}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (queued.size >= MAX_QUEUED) {
      onNotice(`plugin publication queue full; retry composition '${compositionId}'`);
      return Promise.resolve(undefined);
    }
    const jobDeferred = Deferred.makeUnsafe<PublishedBundle | undefined, ForwardedError>();
    const start = () => {
      const worker = new Worker(workerUrl, {
        workerData: { stateDir, publicationRoot, assetsDir, profile, minimumLogLevel: effectiveLogLevel },
      });
      workers.add(worker);
      let result: PublishedBundle | undefined;
      worker.once('message', (value: PublishedBundle) => {
        result = value;
      });
      worker.once('error', (error) => {
        onNotice(
          `plugin composition '${compositionId}' could not be signed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      worker.once('exit', (code) => {
        workers.delete(worker);
        if (code === 0 && result !== undefined && !closed && pending.get(compositionId) === job) {
          let finalBundle: PublishedBundle = result;
          if (durableRoot !== undefined && slotKey !== undefined && signer !== undefined) {
            try {
              const targetParent = path.join(
                durableRoot,
                `${slotKey}-${String(result.signed.manifest.revision)}-${compositionId.slice(0, 12)}`,
              );
              const targetAssets = path.join(targetParent, 'assets');
              fs.rmSync(targetParent, { recursive: true, force: true });
              fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
              fs.renameSync(result.assetsDir, targetAssets);
              fs.rmSync(path.dirname(result.assetsDir), { recursive: true, force: true });
              const { replacedAssetsDir } = commitCurrentPublication(stateDir, signer.publicKey(), slotKey, {
                compositionId,
                profile,
                revision: result.signed.manifest.revision,
                assetsDir: targetAssets,
                signed: result.signed,
              });
              finalBundle = { signed: result.signed, assetsDir: targetAssets };
              durableDirs.add(targetAssets);
              if (replacedAssetsDir !== undefined) {
                durableDirs.delete(replacedAssetsDir);
                const stillLive = [...byRoute.values()].some((entry) => entry.assetsDir === replacedAssetsDir);
                if (!stillLive) {
                  void asyncFs
                    .rm(path.dirname(replacedAssetsDir), { recursive: true, force: true })
                    .catch((error: unknown) =>
                      onNotice(`Could not remove replaced durable publication: ${String(error)}`),
                    );
                }
              }
            } catch (error) {
              onNotice(
                `durable publication commit failed for '${slotKey}': ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          byComposition.set(compositionId, finalBundle);
          byRoute.set(routeKey(compositionId, finalBundle.signed.manifest.revision), finalBundle);
          Deferred.doneUnsafe(jobDeferred, Exit.succeed(finalBundle));
        } else {
          if (result !== undefined)
            void asyncFs
              .rm(path.dirname(result.assetsDir), { recursive: true, force: true })
              .catch((error: unknown) => onNotice(`Could not remove unused publication: ${String(error)}`));
          Deferred.doneUnsafe(jobDeferred, Exit.succeed(undefined));
        }
      });
    };
    const job = Effect.runPromise(Deferred.await(jobDeferred))
      .catch((error: unknown) => {
        throw error instanceof ForwardedError ? error.cause : error;
      })
      .finally(() => {
        if (pending.get(compositionId) === job) pending.delete(compositionId);
        drain();
      });
    queued.set(compositionId, (admitted) => {
      if (!admitted) {
        Deferred.doneUnsafe(jobDeferred, Exit.succeed(undefined));
        return;
      }
      try {
        start();
      } catch (cause) {
        Deferred.doneUnsafe(jobDeferred, Exit.fail(new ForwardedError({ cause })));
      }
    });
    pending.set(compositionId, job);
    drain();
    return job;
  };

  return {
    prepare,
    published: (id) => byComposition.get(id),
    release(compositionId) {
      pending.delete(compositionId);
      queued.get(compositionId)?.(false);
      queued.delete(compositionId);
      const bundle = byComposition.get(compositionId);
      if (!bundle) return;
      byComposition.delete(compositionId);
      byRoute.delete(routeKey(compositionId, bundle.signed.manifest.revision));
      // Keep the authoritative durable snapshot on disk across clean restarts; replaced ones are reaped on commit.
      if (!durableDirs.has(bundle.assetsDir)) {
        void asyncFs
          .rm(path.dirname(bundle.assetsDir), { recursive: true, force: true })
          .catch((error: unknown) => onNotice(`Could not remove publication: ${String(error)}`));
      }
    },
    get: (compositionId, revision) => byRoute.get(routeKey(compositionId, revision)),
    publicKey: () => signer?.publicKey(),
    attest: (tag, fields) => signer?.attest(tag, fields),
    close: async () => {
      if (closed) return;
      closed = true;
      byComposition.clear();
      byRoute.clear();
      pending.clear();
      for (const cancel of queued.values()) cancel(false);
      queued.clear();
      await Promise.all([...workers].map((worker) => worker.terminate()));
      if (publicationRoot !== undefined) await asyncFs.rm(publicationRoot, { recursive: true, force: true });
    },
  };
}
