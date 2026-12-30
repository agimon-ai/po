import { getOrThrow } from '@agimon-ai/po-core/platform';
import { Effect, Layer } from 'effect';

import { WorkflowContentError } from '../../dataTypes/WorkflowContentError';
import { errnoCode } from '../../dataTypes/workflowPlatform';
import type { RunDirectory, RunDirectoryEntry } from '../../schemas/workflowEngine';
import { WorkflowContentService } from '../workflowContent';
import type { WorkflowContentRun } from '../workflowContent/type';
import { dirname, relative, resolve } from '../workflowHost/path';
import { RunDirectory as Directory, WorkflowContent, WorkflowRuntimeEnv } from '../workflowLayers';
import { workflowSha256 } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowArtifactVersion } from '../workflowStore/type';
import type {
  RunDirectoryInspectedEntry,
  RunDirectoryInspection,
  RunDirectoryInspectOptions,
  RunDirectoryEntryState,
  RunDirectorySnapshot,
  RunDirectoryWrite,
  RunDirectoryWriter,
  StepArtifactSnapshot,
  StepArtifactWarning,
} from './types';

const MISSING_STATE = 'missing';

/** A sealed version as the write record ownership checks read: who wrote which state, and when. */
function toWrite(version: WorkflowArtifactVersion): RunDirectoryWrite {
  const { job, step, jobId } = version.writer;
  return {
    path: version.path,
    sha: version.sha,
    ...(version.mtimeMs === undefined ? {} : { mtimeMs: version.mtimeMs }),
    ...(job === undefined ? {} : { job }),
    ...(step === undefined ? {} : { step }),
    ...(jobId === undefined ? {} : { jobId }),
    at: new Date(version.createdAt).toISOString(),
  };
}
const BUILT_IN_ENTRIES: RunDirectoryEntry[] = [
  {
    path: 'run.json',
    kind: 'file',
    description: 'Runner-owned workflow identity, lifecycle, recovery, and resolved run-directory declaration.',
  },
  {
    path: 'context.md',
    kind: 'file',
    description: 'Read-only export of the run prompt and repair references, rendered from the run record.',
  },
  {
    path: 'changelog.md',
    kind: 'file',
    description: 'Shared append-only handoff log maintained by workflow jobs.',
  },
  {
    path: 'fix.md',
    kind: 'file',
    description: 'Ephemeral repair request consumed and archived by the runner.',
  },
  {
    path: 'proceed.md',
    kind: 'file',
    description: 'Ephemeral forward-jump request consumed by the runner during an active repair.',
  },
  {
    path: 'issues',
    kind: 'directory',
    description: 'Runner-owned durable issue and repair records.',
  },
];

const UNREADABLE_FINGERPRINT = 'inaccessible';

export class RunDirectoryService {
  private readonly content: WorkflowContentService;

  constructor(
    readonly runtime: WorkflowRuntimeContext,
    recording?: ConstructorParameters<typeof WorkflowContentService>[1] | WorkflowContentService,
  ) {
    this.content =
      recording instanceof WorkflowContentService ? recording : new WorkflowContentService(runtime, recording);
  }

  async materialize(runDir: string, declaration: RunDirectory | undefined, dryRun = false): Promise<void> {
    if (!declaration || dryRun) return;

    const directories = declaration.entries
      .filter((entry) => entry.kind === 'directory')
      .sort((left, right) => left.path.split('/').length - right.path.split('/').length);
    for (const entry of directories) {
      getOrThrow(
        await this.runtime.fs.createDir(
          this.resolveEntryPath(runDir, entry.path),
          { recursive: true },
          this.runtime.ioContext,
        ),
      );
    }

    for (const entry of declaration.entries.filter((candidate) => candidate.kind === 'file')) {
      const targetPath = this.resolveEntryPath(runDir, entry.path);
      getOrThrow(await this.runtime.fs.createDir(dirname(targetPath), { recursive: true }, this.runtime.ioContext));
      try {
        await this.runtime.workflowHost.writeExclusive(targetPath, entry['initial-content'] ?? '');
      } catch (error) {
        if (errnoCode(error) !== 'EEXIST') throw error;
      }
    }
  }

  async inspect(
    runDir: string,
    declaration: RunDirectory | undefined,
    options: RunDirectoryInspectOptions = {},
  ): Promise<RunDirectoryInspection> {
    const declaredEntries = declaration?.entries ?? [];
    const entries = await Promise.all(
      [...BUILT_IN_ENTRIES, ...declaredEntries].map(async (entry) =>
        this.inspectEntry(runDir, entry, declaration, options),
      ),
    );
    return {
      description: declaration?.description ?? 'Workflow run files managed by the workflow engine.',
      entries,
      jobName: options.jobName,
      runDir,
    };
  }

  snapshot(inspection: RunDirectoryInspection): RunDirectorySnapshot {
    return {
      fingerprints: Object.fromEntries(inspection.entries.map((entry) => [entry.path, entry.fingerprint])),
    };
  }

  async snapshotStepArtifacts(runDir: string, paths: string[]): Promise<StepArtifactSnapshot[]> {
    return Promise.all(
      paths.map(async (path) => {
        const targetPath = this.resolveEntryPath(runDir, path);
        try {
          const stats = getOrThrow(await this.runtime.fs.fileInfo(targetPath, this.runtime.ioContext));
          if (stats.kind !== 'file') return { path };
          return { fingerprint: await this.fingerprint(targetPath, 'file'), path };
        } catch {
          return { path };
        }
      }),
    );
  }

  async findStepArtifactWarnings(runDir: string, snapshots: StepArtifactSnapshot[]): Promise<StepArtifactWarning[]> {
    const warnings = await Promise.all(
      snapshots.map(async (snapshot): Promise<StepArtifactWarning | null> => {
        const status = await this.stepArtifactStatus(runDir, snapshot);
        if (status === undefined) return null;
        return {
          path: snapshot.path,
          status,
          ...(snapshot.description === undefined ? {} : { description: snapshot.description }),
        };
      }),
    );
    return warnings.filter((warning): warning is StepArtifactWarning => warning !== null);
  }

  /** What is wrong with one artifact, or undefined once it was written. */
  private async stepArtifactStatus(
    runDir: string,
    snapshot: StepArtifactSnapshot,
  ): Promise<StepArtifactWarning['status'] | undefined> {
    // A job's output is written once anything changed since the job began, removal included.
    if (snapshot.job !== undefined) {
      const state = await this.entryState(runDir, snapshot.path, snapshot.kind ?? 'file');
      if (state.sha === UNREADABLE_FINGERPRINT) return 'inaccessible';
      return state.sha === snapshot.fingerprint && state.mtimeMs === snapshot.mtimeMs ? 'unchanged' : undefined;
    }
    const targetPath = this.resolveEntryPath(runDir, snapshot.path);
    try {
      const stats = getOrThrow(await this.runtime.fs.fileInfo(targetPath, this.runtime.ioContext));
      if (stats.kind !== 'file') return 'inaccessible';
      if (stats.size === 0) return 'empty';
      return (await this.fingerprint(targetPath, 'file')) === snapshot.fingerprint ? 'unchanged' : undefined;
    } catch (error) {
      return ['ENOENT', 'not_found'].includes(String((error as { code?: string }).code)) ? 'missing' : 'inaccessible';
    }
  }

  /** What an entry holds now. */
  async entryState(runDir: string, path: string, kind: RunDirectoryEntry['kind']): Promise<RunDirectoryEntryState> {
    const targetPath = this.resolveEntryPath(runDir, path);
    try {
      const stats = getOrThrow(await this.runtime.fs.fileInfo(targetPath, this.runtime.ioContext));
      if (kind === 'directory' ? stats.kind !== 'directory' : stats.kind !== 'file') {
        return { sha: `incompatible:${stats.kind}`, mtimeMs: stats.mtimeMs };
      }
      return { sha: await this.fingerprint(targetPath, kind), mtimeMs: stats.mtimeMs };
    } catch (error) {
      return {
        sha: ['ENOENT', 'not_found'].includes(String((error as { code?: string }).code))
          ? MISSING_STATE
          : UNREADABLE_FINGERPRINT,
      };
    }
  }

  /** Every write sealed in the run's lineage, oldest first. */
  async readWrites(runId: string): Promise<RunDirectoryWrite[]> {
    return (await this.content.history(runId)).map(toWrite);
  }

  /**
   * Seal each entry that changed since its head as a version written by
   * `writer`: new content, the same content rewritten, or its removal. Without
   * a writer, the change happened outside any step. Returns every write of
   * the run's lineage, oldest first, the new ones last.
   */
  async recordWrites(
    run: WorkflowContentRun,
    entries: readonly Pick<RunDirectoryEntry, 'path' | 'kind'>[],
    writer?: RunDirectoryWriter,
  ): Promise<RunDirectoryWrite[]> {
    await this.content.seal(run, entries, writer ? { ...writer } : {});
    return await this.readWrites(run.runId);
  }

  formatInspection(inspection: RunDirectoryInspection): string {
    const jobSuffix = inspection.jobName ? ` for job ${inspection.jobName}` : '';
    const lines = [`Workflow run directory${jobSuffix}: ${inspection.runDir}`, inspection.description, ''];
    for (const entry of inspection.entries) {
      const producers = entry.producedBy.length > 0 ? `, produced by ${entry.producedBy.join(', ')}` : '';
      lines.push(
        `- [${entry.status}] ${entry.path} (${entry.kind}, ${entry.relation}${producers}): ${entry.description}`,
      );
    }
    lines.push(
      'Each job must write the entries it produces before it ends (new content, a rewrite, or removal), or the job fails. Each write is sealed as an immutable version that records which job and step wrote it.',
    );
    return lines.join('\n');
  }

  private async inspectEntry(
    runDir: string,
    entry: RunDirectoryEntry,
    declaration: RunDirectory | undefined,
    options: RunDirectoryInspectOptions,
  ): Promise<RunDirectoryInspectedEntry> {
    const builtIn = BUILT_IN_ENTRIES.some((candidate) => candidate.path === entry.path);
    const producedBy = entry['produced-by'] ?? [];
    const relation = builtIn ? 'built-in' : this.resolveRelation(producedBy, options.jobName, options.jobOrder);
    if (options.planned && !builtIn) {
      return {
        description: entry.description,
        kind: entry.kind,
        path: entry.path,
        producedBy,
        relation,
        status: 'missing',
      };
    }

    const targetPath = this.resolveEntryPath(runDir, entry.path);
    try {
      getOrThrow(await this.runtime.fs.fileInfo(targetPath, this.runtime.ioContext));
      const stats = getOrThrow(await this.runtime.fs.fileInfo(targetPath, this.runtime.ioContext));
      if (
        (entry.kind === 'file' && stats.kind !== 'file') ||
        (entry.kind === 'directory' && stats.kind !== 'directory')
      ) {
        return {
          description: entry.description,
          fingerprint: `incompatible:${stats.kind}`,
          kind: entry.kind,
          path: entry.path,
          producedBy,
          relation,
          status: 'incompatible',
        };
      }
      const fingerprint = await this.fingerprint(targetPath, entry.kind);
      const status = await this.resolveStatus(targetPath, entry, declaration, builtIn, fingerprint);
      return {
        description: entry.description,
        fingerprint,
        kind: entry.kind,
        path: entry.path,
        producedBy,
        relation,
        status,
      };
    } catch (error) {
      const status = ['ENOENT', 'not_found'].includes(String((error as { code?: string }).code))
        ? 'missing'
        : 'inaccessible';
      return {
        description: entry.description,
        fingerprint: status === 'inaccessible' ? UNREADABLE_FINGERPRINT : undefined,
        kind: entry.kind,
        path: entry.path,
        producedBy,
        relation,
        status,
      };
    }
  }

  private resolveRelation(producedBy: string[], jobName?: string, jobOrder?: string[]) {
    if (!jobName || producedBy.length === 0) return 'shared' as const;
    if (producedBy.includes(jobName)) return 'output' as const;
    const currentIndex = jobOrder?.indexOf(jobName) ?? -1;
    const producerIndexes = producedBy.map((producer) => jobOrder?.indexOf(producer) ?? -1);
    return producerIndexes.some((index) => index >= 0 && index < currentIndex)
      ? ('input' as const)
      : ('future' as const);
  }

  private async resolveStatus(
    targetPath: string,
    entry: RunDirectoryEntry,
    declaration: RunDirectory | undefined,
    builtIn: boolean,
    fingerprint: string,
  ) {
    if (entry.kind === 'directory') {
      return getOrThrow(await this.runtime.fs.listDir(targetPath, this.runtime.ioContext)).map((entry) => entry.name)
        .length === 0
        ? ('empty' as const)
        : ('populated' as const);
    }
    if (builtIn && !declaration?.entries.some((candidate) => candidate.path === entry.path)) {
      return getOrThrow(await this.runtime.fs.readBinaryFile(targetPath, this.runtime.ioContext)).length === 0
        ? ('empty' as const)
        : ('populated' as const);
    }
    const initialFingerprint = await workflowSha256(this.runtime, entry['initial-content'] ?? '');
    return fingerprint === initialFingerprint ? ('initial' as const) : ('populated' as const);
  }

  private async fingerprint(targetPath: string, kind: RunDirectoryEntry['kind']): Promise<string> {
    if (kind === 'file')
      return workflowSha256(
        this.runtime,
        getOrThrow(await this.runtime.fs.readBinaryFile(targetPath, this.runtime.ioContext)),
      );
    return await this.content.folderFingerprint(targetPath);
  }

  private resolveEntryPath(runDir: string, entryPath: string): string {
    const targetPath = resolve(runDir, entryPath);
    const relativePath = relative(resolve(runDir), targetPath);
    if (relativePath.startsWith('..') || relativePath === '') {
      throw new WorkflowContentError({
        code: 'WORKFLOW_CONTENT_UNAVAILABLE',
        message: `Unsafe workflow run-directory path: ${entryPath}`,
      });
    }
    return targetPath;
  }
}

export const RunDirectoryLayer = Layer.effect(
  Directory,
  Effect.gen(function* () {
    return new RunDirectoryService(yield* WorkflowRuntimeEnv, yield* WorkflowContent);
  }),
);
