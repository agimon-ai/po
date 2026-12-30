import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { workflowBoundaryFailure, type WorkflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import type { WorkflowArtifactVersionView, WorkflowArtifactView } from '../../types/webWorkflowTerminal';
import { path, posix } from '../workflowHost/path';
import { runWorkflowBoundary } from '../workflowInvocation';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowArtifactVersion } from '../workflowStore/type';
import type { WorkflowArtifactStorage, WorkflowRunLocation } from './type';
export const WORKFLOW_ARTIFACT_SERVICE = 'po/artifacts';
/** po-artifact's storage, read structurally so po-workflow does not depend on its runtime. */
export const WORKFLOW_ARTIFACT_CONTRACT = defineServiceContract<WorkflowArtifactStorage>()(WORKFLOW_ARTIFACT_SERVICE, {
  scope: 'host',
  description: 'Artifact roots for sessions and the visibility rules that keep workflow engine state out of listings.',
});
const OWNER_SEPARATOR = '~';
const SESSION_ID = /^[a-zA-Z0-9_-]+$/u;
const REGISTRY_DIR_NAME = 'workflow';
const PRIVATE_NAMES: readonly string[] = [
  'run.json',
  'repair.json',
  'stop-request.json',
  'pause-request.json',
  'finalizing.json',
  'recovery-claim.json',
  'recovery-adoption.json',
];

/** A presentation key, never a directory or a replacement for the engine's run key. */
export function workflowRouteKey(owner: string, runKey: string): string {
  return `${owner}${OWNER_SEPARATOR}${runKey}`;
}

export function parseWorkflowRouteKey(value: string): { owner: string; runKey: string } | undefined {
  const separator = value.indexOf(OWNER_SEPARATOR);
  if (separator < 1) return undefined;
  const owner = value.slice(0, separator);
  const runKey = value.slice(separator + 1);
  return SESSION_ID.test(owner) && /^[\w.@-]+$/u.test(runKey) && runKey !== '.' && runKey !== '..'
    ? { owner, runKey }
    : undefined;
}

/** A session's registry home: its artifact root's `workflow` folder, derived from the admitted host home. */
export function sessionWorkflowHome(
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  sessionId: string,
): string {
  return path.join(piAgentDirectory(environment, homeDirectory, path), 'po-artifacts', sessionId, REGISTRY_DIR_NAME);
}

/** The session owning a registry home, when the home is a session artifact root. */
export function workflowHomeOwner(homeDir: string): string | undefined {
  const owner = path.basename(path.dirname(homeDir));
  return path.basename(homeDir) === REGISTRY_DIR_NAME && SESSION_ID.test(owner) ? owner : undefined;
}

function locationOf(homeDir: string): WorkflowRunLocation {
  const ownerSessionId = workflowHomeOwner(homeDir);
  return ownerSessionId === undefined ? { homeDir } : { homeDir, ownerSessionId };
}

/**
 * Every registry home with a visible run, read from the workflow store. Run homes are never
 * discovered by scanning folders, so a run the store does not know is not found.
 */
export const workflowRunLocationsEffect = (
  runtime: WorkflowRuntimeContext,
  include: readonly string[] = [],
): Effect.Effect<WorkflowRunLocation[], WorkflowConfigurationError | WorkflowBoundaryFailure> =>
  Effect.gen(function* () {
    const store = runtime.workflowStore?.();
    if (!store)
      return yield* new WorkflowConfigurationError({
        message: 'Workflow run state requires the Po database (po/db), which this host has not bound.',
      });
    const authorities = yield* workflowPromise(() => store.listAuthorities());
    return [...new Set([...include, ...authorities])].map(locationOf);
  });

export async function workflowRunLocations(
  runtime: WorkflowRuntimeContext,
  include: readonly string[] = [],
): Promise<WorkflowRunLocation[]> {
  return runWorkflowBoundary(
    runtime.invocation ?? createUnmountedWorkflowInvocation(),
    'list_run_locations',
    workflowRunLocationsEffect(runtime, include),
  );
}
/**
 * Registry records, recovery capabilities and sealed version bytes are backend state, not
 * downloadable output; sealed versions are read through the version routes instead.
 */
export function workflowOutputVisible(relativePath: string, kind: 'file' | 'directory'): boolean {
  const parts = relativePath.split('/');
  if (parts[0] === 'dynamic' || parts[0] === '.workflow') return false;
  if (parts.some((part) => part === '..' || part === '.' || part.includes('\\'))) return false;
  if (parts.some((part) => /(?:\.lock|\.tmp)(?:\.|$)/u.test(part))) return false;
  return !parts.some((part) => PRIVATE_NAMES.includes(part)) && (kind === 'directory' || parts.at(-1) !== '');
}

/**
 * Session-relative artifact paths: the registry home `workflow/workspaces/<ws>/<stage>/<run>/...` and the
 * run folders `workflows/<ws>/<run>/...`. Both hold engine state beside output, so the same output rule applies.
 */
export function workflowArtifactVisible(relativePath: string, kind: 'file' | 'directory'): boolean {
  const [root, ...parts] = relativePath.split('/').filter(Boolean);
  if (root === 'workflows') {
    if (parts.length < 3) return kind === 'directory' && workflowOutputVisible(parts.join('/'), kind);
    return workflowOutputVisible(parts.slice(2).join('/'), kind);
  }
  if (root !== 'workflow') return false;
  if (parts.length === 0) return kind === 'directory';
  if (parts[0] !== 'workspaces') return false;
  if (parts.length < 5) return kind === 'directory' && workflowOutputVisible(parts.join('/'), kind);
  return (
    ['running', 'completed', 'error'].includes(parts[2] ?? '') && workflowOutputVisible(parts.slice(4).join('/'), kind)
  );
}

/** A path inside the run directory, or undefined when it points anywhere else. */
export const resolveInsideRunDirEffect = (
  runtime: WorkflowRuntimeContext,
  runDir: string,
  requested: string,
): Effect.Effect<string | undefined> => resolveOutputEffect(runtime, runDir, requested);

export async function resolveInsideRunDir(
  runtime: WorkflowRuntimeContext,
  runDir: string,
  requested: string,
): Promise<string | undefined> {
  return runWorkflowBoundary(
    runtime.invocation ?? createUnmountedWorkflowInvocation(),
    'resolve_inside_run_dir',
    resolveInsideRunDirEffect(runtime, runDir, requested),
  );
}

const resolveOutputEffect = (
  runtime: WorkflowRuntimeContext,
  runDir: string,
  requested: string,
  canonicalRoot?: string,
): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const resolved = path.resolve(runDir, requested);
    const root = path.resolve(runDir);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return undefined;
    const realRoot =
      canonicalRoot ??
      (yield* workflowPromise(() => runtime.fs.canonicalPath(root, runtime.ioContext)).pipe(
        Effect.flatMap((result) => Effect.try({ try: () => getOrThrow(result), catch: workflowBoundaryFailure })),
      ));
    // Existing targets need only one lookup. For pending paths still check
    // the nearest existing ancestor, including symlinks, before reading.
    let ancestor = resolved;
    let target = yield* workflowPromise(() => runtime.fs.canonicalPath(ancestor, runtime.ioContext));
    while (!target.ok && target.error.code === 'not_found') {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return undefined;
      ancestor = parent;
      target = yield* workflowPromise(() => runtime.fs.canonicalPath(ancestor, runtime.ioContext));
    }
    const real = yield* Effect.try({ try: () => getOrThrow(target), catch: workflowBoundaryFailure });
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) return undefined;
    return resolved;
  }).pipe(
    // Missing or inaccessible run roots cannot safely be read.
    Effect.orElseSucceed(() => undefined),
  );

type ArtifactFileInfo = Extract<
  Awaited<ReturnType<WorkflowRuntimeContext['fs']['fileInfo']>>,
  { readonly ok: true }
>['value'];

const statOfEffect = (
  runtime: WorkflowRuntimeContext,
  target: string,
): Effect.Effect<ArtifactFileInfo | undefined, WorkflowBoundaryFailure> =>
  workflowPromise(() => runtime.fs.fileInfo(target, runtime.ioContext)).pipe(
    Effect.map((result) => (result.ok ? result.value : undefined)),
  );

function stateOf(stats: ArtifactFileInfo | undefined): WorkflowArtifactView['state'] {
  if (stats === undefined) return 'pending';
  if (stats.kind === 'directory') return 'written';
  return stats.size === 0 ? 'empty' : 'written';
}

const artifactViewOfEffect = (
  runtime: WorkflowRuntimeContext,
  runDir: string,
  realRoot: string | undefined,
  entry: Omit<WorkflowArtifactView, 'state' | 'size' | 'modifiedAt'>,
): Effect.Effect<WorkflowArtifactView, WorkflowBoundaryFailure> =>
  Effect.gen(function* () {
    const target =
      realRoot === undefined ? undefined : yield* resolveOutputEffect(runtime, runDir, entry.path, realRoot);
    const stats = target === undefined ? undefined : yield* statOfEffect(runtime, target);
    return {
      ...entry,
      kind: stats?.kind === 'directory' ? 'directory' : entry.kind,
      state: target === undefined ? 'unreadable' : stateOf(stats),
      ...(stats === undefined ? {} : { size: stats.size, modifiedAt: new Date(stats.mtimeMs).toISOString() }),
    };
  });

/** What the run directory holds: the workflow's own declaration first, then the files nobody declared. */
export const readRunArtifactsEffect = (
  runtime: WorkflowRuntimeContext,
  runDir: string,
  record: WorkflowRunRecord,
  directory = '',
): Effect.Effect<WorkflowArtifactView[], WorkflowBoundaryFailure> =>
  Effect.gen(function* () {
    const declared = (record.runDirectory?.entries ?? [])
      .filter(
        (entry) =>
          (!directory || posix.dirname(entry.path) === directory) && workflowOutputVisible(entry.path, entry.kind),
      )
      .map((entry) => ({
        path: entry.path,
        kind: entry.kind,
        description: entry.description,
        producedBy: entry['produced-by'] ?? [],
        declared: true,
      }));
    const claimed = new Set(declared.map((entry) => entry.path));
    const listResult = yield* workflowPromise(() =>
      runtime.fs.listDir(path.join(runDir, directory), runtime.ioContext),
    );
    const names = yield* Effect.try({ try: () => getOrThrow(listResult), catch: workflowBoundaryFailure });
    const found = names
      .flatMap((entry) => {
        const relative = posix.join(directory, entry.name);
        const kind = entry.kind === 'directory' ? ('directory' as const) : ('file' as const);
        if (claimed.has(relative) || !workflowOutputVisible(relative, kind)) return [];
        return [{ path: relative, kind, description: '', producedBy: [], declared: false }];
      })
      .sort((left, right) => left.path.localeCompare(right.path));
    const entries = [...declared, ...found];
    if (!entries.length) return [];
    // Pin the canonical root for this listing only. Each target still checks its own ancestors.
    const realRoot = yield* workflowPromise(() =>
      runtime.fs.canonicalPath(path.resolve(runDir), runtime.ioContext),
    ).pipe(
      Effect.flatMap((result) => Effect.try({ try: () => getOrThrow(result), catch: workflowBoundaryFailure })),
      Effect.orElseSucceed(() => undefined),
    );
    return yield* Effect.forEach(entries, (entry) => artifactViewOfEffect(runtime, runDir, realRoot, entry), {
      concurrency: 16,
    });
  });

export async function readRunArtifacts(
  runtime: WorkflowRuntimeContext,
  runDir: string,
  record: WorkflowRunRecord,
  directory = '',
): Promise<WorkflowArtifactView[]> {
  return runWorkflowBoundary(
    runtime.invocation ?? createUnmountedWorkflowInvocation(),
    'read_run_artifacts',
    readRunArtifactsEffect(runtime, runDir, record, directory),
  );
}
/** Formats one sealed artifact version row into the shared wire view. */
export function formatArtifactVersion(version: WorkflowArtifactVersion): WorkflowArtifactVersionView {
  return {
    versionId: version.versionId,
    seq: version.seq,
    sha: version.sha,
    size: version.size,
    ...(version.writer.job === undefined ? {} : { job: version.writer.job }),
    ...(version.writer.step === undefined ? {} : { step: version.writer.step }),
    sealedAt: new Date(version.createdAt).toISOString(),
    swept: version.swept === true,
  };
}
