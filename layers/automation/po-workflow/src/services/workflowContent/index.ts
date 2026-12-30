import { getOrThrow } from '@agimon-ai/po-core/platform';
import { Effect, Layer } from 'effect';

import { WorkflowContentError } from '../../dataTypes/WorkflowContentError';
import { WorkflowStoreError } from '../../dataTypes/WorkflowStoreError';
import { dirname, relative, resolve } from '../workflowHost/path';
import { runWorkflowBoundary } from '../workflowInvocation';
import { WorkflowRuntimeEnv, WorkflowContent } from '../workflowLayers';
import { workflowSha256, workflowPromise, createUnmountedWorkflowInvocation } from '../workflowRuntime';
import { makeKeyedSemaphore, createKeyedSemaphore } from '../workflowRuntime/concurrency';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowArtifactVersion, WorkflowArtifactWriter, WorkflowStorePort } from '../workflowStore/type';
import type { WorkflowContentCapture, WorkflowContentEntry, WorkflowContentRun } from './type';

/** Sealed bytes live under the run directory, one immutable object per version. */
export const WORKFLOW_VERSIONS_DIRECTORY = '.workflow/versions';
const MISSING = 'missing';
const INACCESSIBLE = 'inaccessible';
/** Head races are settled by compare-and-set; a writer re-reads and retries this many times. */
const COMMIT_ATTEMPTS = 4;

const isMissing = (error: unknown) => ['ENOENT', 'not_found'].includes(String((error as { code?: string }).code));
const unchanged = (head: WorkflowArtifactVersion | undefined, capture: WorkflowContentCapture) =>
  head !== undefined && head.sha === capture.sha && head.mtimeMs === capture.mtimeMs;

/**
 * Seals run-directory entries into immutable versions: bytes through `po/fs`, history and heads in
 * the workflow store. A crash between the two leaves an unreferenced object, never a false head.
 */
export class WorkflowContentService {
  constructor(
    private readonly runtime: WorkflowRuntimeContext,
    private readonly sealing = createKeyedSemaphore<string>(),
  ) {}

  /** What an entry holds now, with the bytes of a readable file. */
  async capture(runDir: string, path: string, kind: WorkflowContentEntry['kind']): Promise<WorkflowContentCapture> {
    const target = this.entryPath(runDir, path);
    try {
      const stats = getOrThrow(await this.runtime.fs.fileInfo(target, this.runtime.ioContext));
      if (stats.kind !== kind) return { sha: `incompatible:${stats.kind}`, size: 0, mtimeMs: stats.mtimeMs };
      if (kind === 'directory') return { sha: await this.folderFingerprint(target), size: 0, mtimeMs: stats.mtimeMs };
      const bytes = getOrThrow(await this.runtime.fs.readBinaryFile(target, this.runtime.ioContext));
      return { sha: await workflowSha256(this.runtime, bytes), size: bytes.byteLength, mtimeMs: stats.mtimeMs, bytes };
    } catch (error) {
      return { sha: isMissing(error) ? MISSING : INACCESSIBLE, size: 0 };
    }
  }

  /** Every version of the run's lineage, oldest first. */
  async history(runId: string, path?: string): Promise<WorkflowArtifactVersion[]> {
    return await this.store().listArtifactVersions(runId, path);
  }

  async heads(runId: string): Promise<WorkflowArtifactVersion[]> {
    return await this.store().listArtifactHeads(runId);
  }

  /**
   * Seal each entry that changed since its head as a new version written by `writer`. Returns the
   * versions this call sealed. Without a writer, the change happened outside any step.
   */
  async seal(
    run: WorkflowContentRun,
    entries: readonly WorkflowContentEntry[],
    writer: WorkflowArtifactWriter = {},
  ): Promise<WorkflowArtifactVersion[]> {
    const seal = async () => {
      const store = this.store();
      const heads = new Map((await store.listArtifactHeads(run.runId)).map((head) => [head.path, head]));
      const sealed: WorkflowArtifactVersion[] = [];
      for (const entry of entries) {
        const capture = await this.capture(run.runDir, entry.path, entry.kind);
        const version = await this.commit(store, run, entry.path, capture, writer, heads.get(entry.path));
        if (version) sealed.push(version);
      }
      return sealed;
    };
    return runWorkflowBoundary(
      this.runtime.invocation ?? createUnmountedWorkflowInvocation(),
      'seal',
      this.sealing(run.runId, Effect.uninterruptible(workflowPromise(seal))),
    );
  }

  /** A sealed version's exact bytes, or undefined for a removal or directory. */
  async read(runDir: string, version: WorkflowArtifactVersion): Promise<Uint8Array | undefined> {
    if (!version.objectKey) return undefined;
    if (version.swept)
      throw new WorkflowContentError({
        code: 'WORKFLOW_CONTENT_UNAVAILABLE',
        message: 'This artifact version was swept.',
        context: { versionId: version.versionId },
      });
    return getOrThrow(
      await this.runtime.fs.readBinaryFile(this.entryPath(runDir, version.objectKey), this.runtime.ioContext),
    );
  }

  /**
   * Remove the bytes of every version no head or reference keeps, leaving tombstone rows. Safe to
   * repeat: a swept version is never a candidate again.
   */
  async sweep(run: WorkflowContentRun): Promise<WorkflowArtifactVersion[]> {
    const store = this.store();
    const candidates = await store.unreferencedArtifactVersions(run.runId);
    for (const version of candidates) {
      getOrThrow(
        await this.runtime.fs.remove(
          this.entryPath(run.runDir, version.objectKey!),
          { force: true },
          this.runtime.ioContext,
        ),
      );
    }
    await store.markArtifactVersionsSwept(candidates.map((version) => version.versionId));
    return candidates;
  }

  private async commit(
    store: WorkflowStorePort,
    run: WorkflowContentRun,
    path: string,
    capture: WorkflowContentCapture,
    writer: WorkflowArtifactWriter,
    initialHead: WorkflowArtifactVersion | undefined,
  ): Promise<WorkflowArtifactVersion | undefined> {
    let head = initialHead;
    for (let attempt = 1; ; attempt++) {
      if (unchanged(head, capture)) return undefined;
      const seq = (head?.seq ?? 0) + 1;
      const objectKey = capture.bytes ? `${WORKFLOW_VERSIONS_DIRECTORY}/${path}/${seq}-${capture.sha}` : undefined;
      if (objectKey) await this.writeObject(run.runDir, objectKey, capture.bytes!);
      try {
        return await store.commitArtifactVersion({
          runId: run.runId,
          path,
          expectedSeq: head?.seq ?? 0,
          sha: capture.sha,
          size: capture.size,
          ...(capture.mtimeMs === undefined ? {} : { mtimeMs: capture.mtimeMs }),
          ...(objectKey ? { objectKey } : {}),
          writer,
        });
      } catch (error) {
        if (
          !(error instanceof WorkflowStoreError && error.code === 'WORKFLOW_STORE_REVISION_CONFLICT') ||
          attempt >= COMMIT_ATTEMPTS
        )
          throw error;
        head = (await store.listArtifactHeads(run.runId)).find((candidate) => candidate.path === path);
      }
    }
  }

  /** A folder's hash over every nested entry: its path, its kind and, for a file, its byte hash. */
  async folderFingerprint(directory: string): Promise<string> {
    return workflowSha256(this.runtime, await this.listing(directory));
  }
  private async listing(directory: string, prefix = ''): Promise<string> {
    const entries = getOrThrow(await this.runtime.fs.listDir(directory, this.runtime.ioContext));
    const lines: string[] = [];
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      const target = resolve(directory, entry.name);
      const name = `${prefix}${entry.name}`;
      const stats = getOrThrow(await this.runtime.fs.fileInfo(target, this.runtime.ioContext));
      if (stats.kind === 'directory') lines.push(`${name}/`, await this.listing(target, `${name}/`));
      else if (stats.kind === 'file')
        lines.push(
          `${name}\t${await workflowSha256(this.runtime, getOrThrow(await this.runtime.fs.readBinaryFile(target, this.runtime.ioContext)))}`,
        );
      else lines.push(`${name}\t${stats.kind}`);
    }
    return lines.filter(Boolean).join('\n');
  }

  /** Objects are named by sequence and hash, so an existing one already holds these bytes. */
  private async writeObject(runDir: string, objectKey: string, bytes: Uint8Array): Promise<void> {
    const target = this.entryPath(runDir, objectKey);
    const limit = this.runtime.workflowHost.maxFileBytes?.(target);
    if (limit !== undefined && bytes.byteLength > limit)
      throw new WorkflowContentError({
        code: 'WORKFLOW_CONTENT_TOO_LARGE',
        message: `Artifact versions are limited to ${limit} bytes on this host.`,
        context: { objectKey, size: bytes.byteLength, limit },
      });
    if (getOrThrow(await this.runtime.fs.exists(target, this.runtime.ioContext))) return;
    getOrThrow(await this.runtime.fs.createDir(dirname(target), { recursive: true }, this.runtime.ioContext));
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    getOrThrow(await this.runtime.fs.writeFile(temporary, bytes, this.runtime.ioContext));
    getOrThrow(await this.runtime.fs.renameFile(temporary, target, this.runtime.ioContext));
  }

  private store(): WorkflowStorePort {
    const store = this.runtime.workflowStore?.();
    if (!store)
      throw new WorkflowContentError({
        code: 'WORKFLOW_CONTENT_UNAVAILABLE',
        message: 'Artifact versions need the workflow store.',
      });
    return store;
  }

  private entryPath(runDir: string, path: string): string {
    const target = resolve(runDir, path);
    const inside = relative(resolve(runDir), target);
    if (inside.startsWith('..') || inside === '')
      throw new WorkflowContentError({
        code: 'WORKFLOW_CONTENT_UNAVAILABLE',
        message: `Unsafe workflow run-directory path: ${path}`,
      });
    return target;
  }
}

export const WorkflowContentLayer = Layer.effect(
  WorkflowContent,
  Effect.gen(function* () {
    return new WorkflowContentService(yield* WorkflowRuntimeEnv, yield* makeKeyedSemaphore<string>());
  }),
);
