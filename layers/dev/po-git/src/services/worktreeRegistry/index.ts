import { ConeFolder, ProfileName } from '@agimon-ai/po-sparo';
import { Cause, Effect, Schedule } from 'effect';
import { Check } from 'typebox/value';

import { PoGitExpectedError } from '../../dataTypes/gitErrors';
import { WorktreeRecordSchema } from '../../schemas/apiContracts';
import { WorktreeWorkflowAttemptSchema } from '../../schemas/worktreeWorkflows';
import {
  WORKTREE_RECORD_VERSION,
  type WorktreeRecord,
  type WorktreeWorkflowAttempt,
  type WorktreeRegistryFile,
  type WorktreeRegistryStore,
} from '../../types/worktreeRegistry';
import { writeJsonAtomic } from '../atomicJson';
import { runGitProgram, type GitInvocation } from '../gitEffect';
import {
  createGitFs,
  requireGitHost,
  writeLockOwner,
  type GitHostCapabilities,
  type GitHostPath,
} from '../gitHostCapabilities';

const LOCK_WAIT_MS = 5000;
const LOCK_RETRY_MS = 25;

function malformedRegistry(): never {
  throw new PoGitExpectedError({
    code: 'registry_read_failed',
    detail: 'The worktree registry is unreadable or malformed.',
    retryable: false,
    recovery: 'Inspect and repair the registry before retrying. It has not been replaced.',
  });
}

/** Explicit v1/v2 read compatibility. Nothing is rewritten until a caller replaces the file. */
function isAbsolutePath(candidate: string, path?: Pick<GitHostPath, 'isAbsolute'>): boolean {
  if (path) return path.isAbsolute(candidate);
  return candidate.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(candidate) || candidate.startsWith('\\\\');
}

export function parseWorktreeRegistry(value: unknown, path?: Pick<GitHostPath, 'isAbsolute'>): WorktreeRecord[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return malformedRegistry();
  const file = value as { version?: unknown; entries?: unknown; workflowAttempts?: unknown; sparoImport?: unknown };
  if ((file.version !== 1 && file.version !== 2) || !Array.isArray(file.entries)) return malformedRegistry();
  if (Object.hasOwn(file, 'workflowAttempts')) {
    if (file.version !== 2 || !Array.isArray(file.workflowAttempts)) return malformedRegistry();
    const keys = new Set<string>();
    for (const attempt of file.workflowAttempts) {
      if (!Check(WorktreeWorkflowAttemptSchema, attempt)) return malformedRegistry();
      const key = JSON.stringify([attempt.launcherSessionId, attempt.attemptId]);
      if (keys.has(key)) return malformedRegistry();
      keys.add(key);
      if (attempt.admission && attempt.admission.attemptId !== attempt.attemptId) return malformedRegistry();
      if (attempt.admission?.state === 'registered' && attempt.admission.run.ownerSessionId !== attempt.sessionId)
        return malformedRegistry();
    }
  }
  if (Object.hasOwn(file, 'sparoImport')) {
    const marker = file.sparoImport as WorktreeRegistryFile['sparoImport'];
    if (
      file.version !== 2 ||
      !marker ||
      typeof marker !== 'object' ||
      Array.isArray(marker) ||
      typeof marker.source !== 'string' ||
      !isAbsolutePath(marker.source, path) ||
      typeof marker.sourceDigest !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(marker.sourceDigest) ||
      typeof marker.completedAt !== 'string' ||
      !Number.isFinite(Date.parse(marker.completedAt)) ||
      !Array.isArray(marker.recordIds) ||
      !marker.recordIds.every((id) => typeof id === 'string' && id !== '')
    )
      return malformedRegistry();
  }
  return file.entries.map((value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return malformedRegistry();
    const record = value as Record<string, unknown>;
    if (record.version !== file.version) return malformedRegistry();
    if (
      file.version === 1 &&
      ['sparseProfile', 'extraFolders', 'sparseFingerprint'].some((key) => Object.hasOwn(record, key))
    )
      return malformedRegistry();
    const normalized = { ...record, version: WORKTREE_RECORD_VERSION };
    if (!Check(WorktreeRecordSchema, normalized) || normalized.id === '') return malformedRegistry();
    if (Object.hasOwn(record, 'sparseProfile') && !ProfileName.safeParse(record.sparseProfile).success)
      return malformedRegistry();
    if (
      Object.hasOwn(record, 'extraFolders') &&
      (!Array.isArray(record.extraFolders) ||
        !record.extraFolders.every((folder) => ConeFolder.safeParse(folder).success))
    )
      return malformedRegistry();
    return normalized;
  });
}

/** Read metadata and records together, with the same fail-closed validation. */
export async function readWorktreeRegistryFile(
  file: string,
  host?: Pick<GitHostCapabilities, 'fs' | 'path'>,
): Promise<WorktreeRegistryFile> {
  const resolvedHost = requireGitHost(host as GitHostCapabilities | undefined);
  const fs = createGitFs(resolvedHost.fs);
  let text: string;
  try {
    text = await fs.readTextFile(file);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return { version: WORKTREE_RECORD_VERSION, entries: [] };
    return malformedRegistry();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return malformedRegistry();
  }
  const entries = parseWorktreeRegistry(parsed, resolvedHost.path);
  const { sparoImport } = parsed as WorktreeRegistryFile;
  const workflowAttempts = [...((parsed as WorktreeRegistryFile).workflowAttempts ?? [])];
  // Imported fork records predate top-level intents. Preserve their attempt identity before any later close.
  for (const record of entries) {
    if (
      !record.workflow ||
      !record.parentSessionId ||
      workflowAttempts.some(
        (attempt) =>
          attempt.launcherSessionId === record.parentSessionId && attempt.attemptId === record.workflow!.attemptId,
      )
    )
      continue;
    workflowAttempts.push({
      attemptId: record.workflow.attemptId,
      fingerprint: record.workflow.fingerprint,
      launcherSessionId: record.parentSessionId,
      branch: record.branch,
      createdAt: record.createdAt,
      state: record.workflow.state,
      worktreeId: record.id,
      sessionId: record.sessionId,
    });
  }
  return {
    version: WORKTREE_RECORD_VERSION,
    entries,
    ...(sparoImport ? { sparoImport } : {}),
    ...(workflowAttempts.length ? { workflowAttempts } : {}),
  };
}

/**
 * Repository mutations hold an exclusive directory lock from the read through
 * the final commit. This works across independently loaded packages and hosts.
 * A crashed owner leaves a visible lock, never a lease another writer may steal.
 */
export function createWorktreeRegistry(
  file: string,
  options: {
    createDirectory?: boolean;
    invocation?: GitInvocation;
    host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostProcess'>;
  } = {},
): WorktreeRegistryStore {
  const capabilities = () => requireGitHost(options.host as GitHostCapabilities | undefined);
  return {
    async list() {
      return [...(await readWorktreeRegistryFile(file, capabilities())).entries];
    },
    async workflowAttempts() {
      return [...((await readWorktreeRegistryFile(file, capabilities())).workflowAttempts ?? [])];
    },
    async replaceWorkflowAttempts(workflowAttempts: readonly WorktreeWorkflowAttempt[]) {
      const host = capabilities();
      const previous = await readWorktreeRegistryFile(file, host);
      const value = { ...previous, workflowAttempts };
      parseWorktreeRegistry(value, host.path);
      await writeJsonAtomic(file, value, host);
    },
    async replace(entries) {
      // Completion is durable registry metadata, not a record. Closing imported
      // entries must not make a later cutover resurrect them from the old source.
      const host = capabilities();
      const previous = await readWorktreeRegistryFile(file, host);
      const value: WorktreeRegistryFile = {
        version: WORKTREE_RECORD_VERSION,
        entries,
        ...(previous.sparoImport ? { sparoImport: previous.sparoImport } : {}),
        ...(previous.workflowAttempts ? { workflowAttempts: previous.workflowAttempts } : {}),
      };
      parseWorktreeRegistry(value, host.path);
      await writeJsonAtomic(file, value, host);
    },
    async transaction<T>(operation: () => T | Promise<T>, signal?: AbortSignal) {
      const host = capabilities();
      const fs = createGitFs(host.fs, host.hostProcess);
      const { path } = host;
      let admitted: Promise<T> | undefined;
      let released = false;
      const lock = `${file}.lock`;
      const program = Effect.gen(function* () {
        if (options.createDirectory !== false)
          yield* Effect.tryPromise({
            try: () => fs.mkdir(path.dirname(file), { recursive: true }),
            catch: (cause) => new Cause.UnknownError(cause),
          });
        const deadline = Date.now() + LOCK_WAIT_MS;
        // Mask only the atomic mkdir and finalizer registration, never the retry delay.
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => fs.mkdir(lock, { mode: 0o700 }),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
          () =>
            Effect.promise(async () => {
              await fs.rm(lock, { recursive: true });
              released = true;
            }),
        ).pipe(
          Effect.retry({
            schedule: Schedule.spaced(LOCK_RETRY_MS),
            while: (error) => (error.cause as { code?: string }).code === 'EEXIST' && Date.now() < deadline,
          }),
          Effect.mapError((error) =>
            (error.cause as { code?: string }).code !== 'EEXIST'
              ? error
              : new PoGitExpectedError({
                  code: 'registry_busy',
                  detail: 'Another worktree operation holds the repository registry.',
                  retryable: true,
                  recovery:
                    'Retry after it finishes. After a host crash, inspect and remove the abandoned worktrees.json.lock directory.',
                }),
          ),
        );
        // An admitted mutation owns the lock through durable commit or rollback.
        // Never detach its Promise on interruption.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* Effect.tryPromise({
              try: () => writeLockOwner(lock, host),
              catch: (cause) => new Cause.UnknownError(cause),
            });
            return yield* Effect.tryPromise({
              try: async () => {
                signal?.throwIfAborted();
                admitted = (async () => operation())();
                return admitted;
              },
              catch: (cause) => new Cause.UnknownError(cause),
            });
          }),
        );
      });
      try {
        return await runGitProgram(Effect.scoped(program), options.invocation, signal);
      } catch (error) {
        // Cancellation after commit must not turn a recorded checkout into a
        // retryable spawn. Preserve the transaction's own settled outcome.
        if (signal?.aborted && released && admitted) return admitted;
        throw error;
      }
    },
  };
}
