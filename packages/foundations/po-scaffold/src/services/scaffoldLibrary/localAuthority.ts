import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { ScaffoldFenceError, ScaffoldLockedError } from '../../dataTypes/scaffoldAuthorityErrors';
import type {
  ScaffoldAdmissionRecord,
  ScaffoldAuthority,
  ScaffoldAuthorityCommitInput,
  ScaffoldLease,
  ScaffoldSetScope,
} from '../../types/scaffold';

interface LockMeta {
  readonly leaseToken: string;
  readonly generation: number;
  readonly acquiredAt: number;
}

interface GenerationRecord {
  readonly generation: number;
}

const encodeKey = (value: string): string =>
  value.replace(/[^a-zA-Z0-9._-]/gu, (ch) => `_${ch.charCodeAt(0).toString(16)}_`);

const sortUnique = (keys: readonly string[]): string[] => [...new Set(keys)].sort();

async function readJson<T>(fs: FileSystem, file: string): Promise<T | undefined> {
  const result = await fs.readTextFile(file, BACKGROUND_CONTEXT);
  if (!result.ok) {
    if (result.error.code === 'not_found') return undefined;
    throw new Error(`Failed to read ${file}: ${result.error.message}`, { cause: result.error });
  }
  return JSON.parse(result.value) as T;
}

async function writeJson(path: Path.Path, fs: FileSystem, file: string, value: unknown): Promise<void> {
  getOrThrow(await fs.createDir(path.dirname(file), { recursive: true }, BACKGROUND_CONTEXT));
  getOrThrow(await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, BACKGROUND_CONTEXT));
}

/**
 * Local-host `ScaffoldAuthority` using an in-process mutex map, fenced lockfiles,
 * and admission JSON under `stateRoot`.
 *
 * Security note: on local hosts where agents share the user's OS account, local
 * admission JSON provides approval-provenance and tamper-evidence, not an OS sandbox.
 */
export function createLocalScaffoldAuthority(options: {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly stateRoot: string;
  readonly now?: () => number;
}): ScaffoldAuthority {
  const { path, fs, stateRoot, now = () => Date.now() } = options;
  const heldInProcess = new Map<string, { leaseToken: string; generation: number; acquiredAt: number }>();

  const admissionPath = (tenantKey: string, scope: ScaffoldSetScope, sourceId: string): string =>
    path.join(stateRoot, 'admissions', encodeKey(tenantKey), scope, `${encodeKey(sourceId)}.json`);

  const lockDirPath = (domainKey: string, key: string): string =>
    path.join(stateRoot, 'locks', encodeKey(domainKey), `${encodeKey(key)}.lock`);

  const lockMetaPath = (domainKey: string, key: string): string => path.join(lockDirPath(domainKey, key), 'meta.json');

  const generationPath = (domainKey: string, key: string): string =>
    path.join(stateRoot, 'generations', encodeKey(domainKey), `${encodeKey(key)}.json`);

  const memKey = (domainKey: string, key: string): string => `${domainKey}\u0000${key}`;

  const readGeneration = async (domainKey: string, key: string): Promise<number> => {
    const rec = await readJson<GenerationRecord>(fs, generationPath(domainKey, key));
    return rec?.generation ?? 0;
  };

  return {
    async readAdmission({ tenantKey, scope, sourceId }, signal) {
      signal.throwIfAborted();
      const record = await readJson<ScaffoldAdmissionRecord>(fs, admissionPath(tenantKey, scope, sourceId));
      if (!record || typeof record.contentDigest !== 'string' || typeof record.admittedAt !== 'string') {
        return undefined;
      }
      return record;
    },

    async acquireLease({ domainKey, keys, staleMs }, signal): Promise<ScaffoldLease> {
      signal.throwIfAborted();
      const ordered = sortUnique(keys);
      const leaseToken = crypto.randomUUID();
      const acquiredAt = now();
      const acquired: string[] = [];

      // Compute shared generation floor across all requested keys.
      let maxGen = 0;
      for (const key of ordered) {
        signal.throwIfAborted();
        const g = await readGeneration(domainKey, key);
        if (g > maxGen) maxGen = g;
      }
      let leaseGeneration = maxGen;

      try {
        for (const key of ordered) {
          signal.throwIfAborted();
          const mk = memKey(domainKey, key);
          const inMem = heldInProcess.get(mk);
          if (inMem && acquiredAt - inMem.acquiredAt < staleMs) {
            throw new ScaffoldLockedError({ message: `scaffold_locked: Template set lease "${key}" is busy.` });
          }

          const dir = lockDirPath(domainKey, key);
          const metaFile = lockMetaPath(domainKey, key);
          getOrThrow(await fs.createDir(path.dirname(dir), { recursive: true }, BACKGROUND_CONTEXT));
          const created = await fs.createDir(dir, { recursive: false }, BACKGROUND_CONTEXT);
          if (!created.ok) {
            const existsRes = await fs.exists(dir, BACKGROUND_CONTEXT);
            if (!existsRes.ok || !existsRes.value) {
              throw new Error(`Failed to create lock directory ${dir}: ${created.error.message}`, {
                cause: created.error,
              });
            }
            const existing = await readJson<LockMeta>(fs, metaFile);
            const age = existing ? acquiredAt - existing.acquiredAt : staleMs;
            if (existing && age < staleMs) {
              throw new ScaffoldLockedError({
                message: `scaffold_locked: Template set lease "${key}" is busy (held since ${new Date(existing.acquiredAt).toISOString()}).`,
              });
            }
            // Stale-lease takeover: fence out the previous holder by bumping generation.
            const prevGen = Math.max(leaseGeneration, existing?.generation ?? 0);
            leaseGeneration = prevGen + 1;
          }
          const meta: LockMeta = { leaseToken, generation: leaseGeneration, acquiredAt };
          await writeJson(path, fs, metaFile, meta);
          heldInProcess.set(mk, meta);
          acquired.push(key);
        }

        // Normalize generation across all acquired keys if a later key triggered stale takeover.
        for (const key of acquired) {
          const meta: LockMeta = { leaseToken, generation: leaseGeneration, acquiredAt };
          await writeJson(path, fs, lockMetaPath(domainKey, key), meta);
          if (leaseGeneration > maxGen) {
            await writeJson(path, fs, generationPath(domainKey, key), { generation: leaseGeneration });
          }
          heldInProcess.set(memKey(domainKey, key), meta);
        }

        return { leaseToken, generation: leaseGeneration };
      } catch (error) {
        // Roll back only keys this call acquired.
        const failures: unknown[] = [];
        for (const key of acquired) {
          try {
            const mk = memKey(domainKey, key);
            if (heldInProcess.get(mk)?.leaseToken === leaseToken) heldInProcess.delete(mk);
            const existing = await readJson<LockMeta>(fs, lockMetaPath(domainKey, key));
            if (existing?.leaseToken === leaseToken) {
              getOrThrow(
                await fs.remove(lockDirPath(domainKey, key), { recursive: true, force: true }, BACKGROUND_CONTEXT),
              );
            }
          } catch (cleanupError) {
            failures.push(cleanupError);
          }
        }
        if (failures.length)
          throw new AggregateError([error, ...failures], 'Lease rollback incomplete. Locks may remain.', {
            cause: error,
          });
        throw error instanceof Error ? error : new Error('Failed to acquire scaffold lease.', { cause: error });
      }
    },

    async releaseLease({ domainKey, keys, leaseToken, expectedGeneration }, signal) {
      signal.throwIfAborted();
      const failures: unknown[] = [];
      for (const key of sortUnique(keys)) {
        try {
          const mk = memKey(domainKey, key);
          const existing = await readJson<LockMeta>(fs, lockMetaPath(domainKey, key));
          // Fenced release: never delete a successor's lock if token or generation changed.
          if (!existing || existing.leaseToken !== leaseToken || existing.generation !== expectedGeneration) {
            continue;
          }
          if (heldInProcess.get(mk)?.leaseToken === leaseToken) heldInProcess.delete(mk);
          getOrThrow(
            await fs.remove(lockDirPath(domainKey, key), { recursive: true, force: true }, BACKGROUND_CONTEXT),
          );
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Lease release incomplete. Locks may remain.');
    },

    async commitMutation(input: ScaffoldAuthorityCommitInput, signal) {
      signal.throwIfAborted();
      const { domainKey, keys, tenantKey, scope, sourceId, leaseToken, expectedGeneration, op } = input;
      const ordered = sortUnique(keys);

      // Verify lease fence on every key before mutating admission or generation.
      for (const key of ordered) {
        const existing = await readJson<LockMeta>(fs, lockMetaPath(domainKey, key));
        if (!existing || existing.leaseToken !== leaseToken || existing.generation !== expectedGeneration) {
          throw new ScaffoldFenceError({ message: 'scaffold_locked: Lease fence expired before commit.' });
        }
      }

      if (op.kind === 'publish') {
        if (op.admit) {
          const record: ScaffoldAdmissionRecord = {
            ...(op.revId === undefined ? {} : { revId: op.revId }),
            contentDigest: op.contentDigest,
            admittedAt: new Date(now()).toISOString(),
          };
          await writeJson(path, fs, admissionPath(tenantKey, scope, sourceId), record);
        }
      } else if (op.kind === 'remove') {
        await fs.remove(admissionPath(tenantKey, scope, sourceId), { force: true }, BACKGROUND_CONTEXT);
      }

      const nextGeneration = expectedGeneration + 1;
      for (const key of ordered) {
        const existing = await readJson<LockMeta>(fs, lockMetaPath(domainKey, key));
        const updated: LockMeta = {
          leaseToken,
          generation: nextGeneration,
          acquiredAt: existing?.acquiredAt ?? now(),
        };
        await writeJson(path, fs, lockMetaPath(domainKey, key), updated);
        await writeJson(path, fs, generationPath(domainKey, key), { generation: nextGeneration });
        heldInProcess.set(memKey(domainKey, key), updated);
      }
      return { generation: nextGeneration };
    },
  };
}
