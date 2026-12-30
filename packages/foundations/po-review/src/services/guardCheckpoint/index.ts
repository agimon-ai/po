import { BACKGROUND_CONTEXT, fileMutationRunner, readTextIfExists, writeFileAtomic } from '@agimon-ai/po-core/platform';

import type {
  GuardCheckpointStore,
  GuardCheckpointStoreOptions,
  GuardOwnerCheckpointFile,
  GuardTargetCheckpoint,
} from './type';

export type {
  GuardCheckpointStore,
  GuardCheckpointStoreOptions,
  GuardOwnerCheckpointFile,
  GuardTargetCheckpoint,
  GuardTargetState,
} from './type';

const MAX_TARGETS_PER_OWNER = 256;

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isProtected(target: GuardTargetCheckpoint): boolean {
  return (
    target.state === 'pendingEdit' ||
    target.state === 'held' ||
    target.state === 'pendingApproval' ||
    target.state === 'denied' ||
    target.acceptedDraftSha256 !== undefined
  );
}

function joinPath(base: string, ...parts: readonly string[]): string {
  return [base.replace(/\/+$/u, ''), ...parts.map((part) => part.replace(/^\/+|\/+$/gu, ''))].join('/');
}

/**
 * Owner-scoped durable guardrail checkpoint store.
 * Stores one JSON file per authenticated owner (`<base>/<sessionId>/<ownerHash>.json`) containing only
 * opaque hashes and state (never raw draft text or model prose). Corrupt files are archived and quarantined
 * durably (`<ownerHash>.quarantined.json`) so that owner stays fail-closed across repeated restarts.
 */
export function createGuardCheckpointStore(options: GuardCheckpointStoreOptions): GuardCheckpointStore {
  const now = options.now ?? Date.now;
  const sessionDir = joinPath(options.baseDirectory, options.sessionId);

  const ownerPaths = async (owner: string) => {
    const hash = (await sha256Hex(owner)).slice(0, 24);
    return {
      checkpoint: joinPath(sessionDir, `${hash}.json`),
      quarantine: joinPath(sessionDir, `${hash}.quarantined.json`),
    };
  };
  type OwnerPaths = Awaited<ReturnType<typeof ownerPaths>>;

  // Share the owner-file queue across cooperating store instances in this process.
  const withOwner = async <T>(owner: string, operation: (paths: OwnerPaths) => Promise<T>): Promise<T> => {
    const paths = await ownerPaths(owner);
    return fileMutationRunner.forKey(paths.checkpoint)(() => operation(paths));
  };

  const ensureDir = async () => {
    const created = await options.fs.createDir(sessionDir, { recursive: true }, BACKGROUND_CONTEXT);
    if (!created.ok) throw new Error(`Failed to create guard checkpoint directory: ${created.error.message}`);
  };

  const loadOwnerUnlocked = async (owner: string, paths: OwnerPaths): Promise<GuardOwnerCheckpointFile> => {
    const quarantineText = await readTextIfExists(options.fs, paths.quarantine, BACKGROUND_CONTEXT);
    if (quarantineText !== undefined) {
      throw new Error(
        `Guardrail state for owner '${owner}' is quarantined due to prior checkpoint corruption. Inspect and clear quarantine before retrying.`,
      );
    }
    const raw = await readTextIfExists(options.fs, paths.checkpoint, BACKGROUND_CONTEXT);
    if (raw === undefined) {
      return { version: 1, sessionId: options.sessionId, owner, targets: {} };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<GuardOwnerCheckpointFile>;
      if (
        parsed?.version !== 1 ||
        parsed.sessionId !== options.sessionId ||
        parsed.owner !== owner ||
        typeof parsed.targets !== 'object' ||
        parsed.targets === null ||
        Array.isArray(parsed.targets)
      ) {
        throw new Error('Checkpoint schema mismatch.');
      }
      return {
        version: 1,
        sessionId: options.sessionId,
        owner,
        targets: { ...parsed.targets },
      };
    } catch (error) {
      await ensureDir();
      const archivePath = paths.checkpoint.replace(/\.json$/u, `.corrupt.${now()}.json`);
      await writeFileAtomic(options.fs, archivePath, raw, BACKGROUND_CONTEXT, options.path);
      await writeFileAtomic(
        options.fs,
        paths.quarantine,
        JSON.stringify({
          owner,
          sessionId: options.sessionId,
          quarantinedAt: now(),
          reason: error instanceof Error ? error.message : String(error),
        }),
        BACKGROUND_CONTEXT,
        options.path,
      );
      throw new Error(
        `Guardrail checkpoint for owner '${owner}' was corrupt and has been quarantined. Guarded effects are blocked until reinspected.`,
      );
    }
  };

  const saveOwnerUnlocked = async (paths: OwnerPaths, doc: GuardOwnerCheckpointFile): Promise<void> => {
    await ensureDir();
    await writeFileAtomic(options.fs, paths.checkpoint, JSON.stringify(doc, null, 2), BACKGROUND_CONTEXT, options.path);
  };

  return {
    isQuarantined: (owner) =>
      withOwner(owner, async (paths) => {
        const text = await readTextIfExists(options.fs, paths.quarantine, BACKGROUND_CONTEXT);
        return text !== undefined;
      }),
    getTarget: (owner, targetKey) =>
      withOwner(owner, async (paths) => {
        const doc = await loadOwnerUnlocked(owner, paths);
        return doc.targets[targetKey];
      }),
    upsertTarget: (owner, entry) =>
      withOwner(owner, async (paths) => {
        const doc = await loadOwnerUnlocked(owner, paths);
        const targets: Record<string, GuardTargetCheckpoint> = { ...doc.targets };
        if (!Object.hasOwn(targets, entry.targetKey) && Object.keys(targets).length >= MAX_TARGETS_PER_OWNER) {
          // Evict oldest unprotected target; never evict protected targets.
          const evictable = Object.values(targets)
            .filter((item) => !isProtected(item))
            .sort((a, b) => a.updatedAt - b.updatedAt);
          if (evictable.length === 0) {
            throw new Error(
              `Guardrail checkpoint capacity (${MAX_TARGETS_PER_OWNER} protected targets) reached for owner '${owner}'. Resolve existing holds before adding new protected targets.`,
            );
          }
          delete targets[evictable[0]!.targetKey];
        }
        targets[entry.targetKey] = entry;
        await saveOwnerUnlocked(paths, { ...doc, targets });
      }),
    deleteTarget: (owner, targetKey) =>
      withOwner(owner, async (paths) => {
        const doc = await loadOwnerUnlocked(owner, paths);
        if (!Object.hasOwn(doc.targets, targetKey)) return;
        const targets = { ...doc.targets };
        delete targets[targetKey];
        await saveOwnerUnlocked(paths, { ...doc, targets });
      }),
  };
}
