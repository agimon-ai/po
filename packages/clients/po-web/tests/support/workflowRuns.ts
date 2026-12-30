import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Self-contained mirror of workflow-mcp's registry layout: the e2e suite
// writes real files the po-workflow plugin's watcher reads, so this
// fixture depends on the ENGINE's disk contract, not on any package source.
const WORKSPACES_DIR_NAME = 'workspaces';
const RUN_RECORD_FILE_NAME = 'run.json';
const PROGRESS_FILE_NAME = 'progress.ndjson';

export type WorkflowStage = 'running' | 'completed' | 'error';

export interface WorkflowRunFixture {
  workspace: string;
  stage: WorkflowStage;
  runKey: string;
  /** Owning session ID (defaults to `record.env.PO_SESSION_ID` when present). */
  ownerSessionId?: string;
  /** Optional workflow description persisted in the run record. */
  workflowDescription?: string;
  /** Optional frozen configuration persisted in po/db (for example `{ workflow }` snapshot). */
  configuration?: Record<string, unknown>;
  /** Merged over the minimal valid record; pass errorMessage, env, etc. here. */
  record?: Record<string, unknown>;
  /** progress.ndjson lines, one event object per entry; omitted means no log yet. */
  progress?: Record<string, unknown>[];
}

/** Structural subset of po-workflow's `po/workflow-store` service needed for e2e fixture seeding. */
export interface WorkflowStoreHandle {
  admitRun(input: {
    authorityId: string;
    workspaceId: string;
    runKey: string;
    runId?: string;
    launcherSessionId: string;
    attemptId: string;
    requestHash: string;
    ownerSessionId: string;
    configuration: Record<string, unknown>;
    context?: Record<string, unknown>;
    state?: Record<string, unknown>;
  }): Promise<{ status: string; run?: { runId: string; revision: number; state: Record<string, unknown> } }>;
  currentActivation(
    authorityId: string,
    owner: string,
  ): Promise<{ authorityId: string; owner: string; token: string; fence: number }>;
  updateRun(input: {
    runId: string;
    expectedRevision: number;
    fence: { authorityId: string; owner: string; token: string; fence: number };
    lifecycle?: 'running' | 'completed' | 'failed' | 'stopped' | 'abandoned';
    state?: Record<string, unknown>;
  }): Promise<{ runId: string; revision: number }>;
  latestRun(input: {
    authorityId: string;
    workspaceId: string;
    runKey: string;
  }): Promise<{ runId: string; revision: number; state: Record<string, unknown> } | undefined>;
  listRuns(input: { authorityId: string; workspaceId?: string }): Promise<Array<{ runId: string; runKey: string }>>;
  appendEvent(runId: string, event: { kind: string; payload: Record<string, unknown> }): Promise<unknown>;
}

const E2E_FIXTURE_OWNER = 'e2e-fixture';
const PROGRESS_EVENT_KIND = 'progress';

/** The run directory a fixture occupies, mirroring the engine's layout. */
export function workflowRunDir(
  homeDir: string,
  fixture: Pick<WorkflowRunFixture, 'workspace' | 'stage' | 'runKey'>,
): string {
  return path.join(homeDir, WORKSPACES_DIR_NAME, fixture.workspace, fixture.stage, fixture.runKey);
}

/** Writes one run the way workflow-mcp lays it out: run.json plus progress.ndjson. */
export function writeWorkflowRun(homeDir: string, fixture: WorkflowRunFixture): void {
  const runDir = workflowRunDir(homeDir, fixture);
  fs.mkdirSync(runDir, { recursive: true });
  const record = {
    displayName: fixture.runKey,
    dryRun: false,
    runKey: fixture.runKey,
    stage: fixture.stage,
    startedAt: new Date().toISOString(),
    workflowPath: `/workspace/automations/${fixture.runKey}.workflow.yml`,
    workflowName: fixture.runKey,
    workspace: fixture.workspace,
    ...fixture.record,
  };
  fs.writeFileSync(path.join(runDir, RUN_RECORD_FILE_NAME), JSON.stringify(record));
  if (fixture.progress !== undefined) {
    fs.writeFileSync(
      path.join(runDir, PROGRESS_FILE_NAME),
      fixture.progress.map((event) => JSON.stringify(event)).join('\n') + '\n',
    );
  }
}

/** The artifact directory a run owns, matching WorkflowRegistryService.getRunDirectory. */
export function workflowArtifactDir(
  homeDir: string,
  fixture: Pick<WorkflowRunFixture, 'workspace' | 'runKey'>,
): string {
  if (path.basename(homeDir) === 'workflow') {
    return path.join(path.dirname(homeDir), 'workflows', fixture.workspace, fixture.runKey);
  }
  return path.join(homeDir, WORKSPACES_DIR_NAME, fixture.workspace, 'runs', fixture.runKey);
}

/** Writes an artifact into the run's directory, matching WorkflowRegistryService's layout. */
export function writeWorkflowArtifact(
  homeDir: string,
  fixture: Pick<WorkflowRunFixture, 'workspace' | 'stage' | 'runKey'>,
  artifactPath: string,
  content: string | Uint8Array,
): void {
  const target = path.join(workflowArtifactDir(homeDir, fixture), artifactPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** Moves a run between stage buckets and rewrites its recorded stage, the way the registry does. */
export function moveWorkflowRun(
  homeDir: string,
  fixture: Pick<WorkflowRunFixture, 'workspace' | 'runKey'>,
  from: WorkflowStage,
  to: WorkflowStage,
  recordPatch: Record<string, unknown> = {},
): void {
  const fromDir = workflowRunDir(homeDir, { ...fixture, stage: from });
  const toDir = workflowRunDir(homeDir, { ...fixture, stage: to });
  fs.mkdirSync(path.dirname(toDir), { recursive: true });
  fs.renameSync(fromDir, toDir);
  const recordPath = path.join(toDir, RUN_RECORD_FILE_NAME);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(recordPath, JSON.stringify({ ...record, stage: to, ...recordPatch }));
}

/**
 * Seeds a workflow run into the host's bound `po/workflow-store` (backed by `po/db`) alongside
 * its run directory, so `readWorkflowRuns` and the workflow API read the registered generation.
 */
export async function seedWorkflowRun(
  store: WorkflowStoreHandle,
  homeDir: string,
  fixture: WorkflowRunFixture,
): Promise<{ runId: string; record: Record<string, unknown> }> {
  const existing = await store.latestRun({
    authorityId: homeDir,
    workspaceId: fixture.workspace,
    runKey: fixture.runKey,
  });
  const existingRunId =
    typeof fixture.record?.runId === 'string' && fixture.record.runId.length > 0
      ? fixture.record.runId
      : (existing?.runId ?? crypto.randomUUID());
  const env = (fixture.record?.env as Record<string, string> | undefined) ?? undefined;
  const ownerSessionId = fixture.ownerSessionId ?? env?.PO_SESSION_ID ?? '';
  const record: Record<string, unknown> = {
    displayName: fixture.runKey,
    dryRun: false,
    runId: existingRunId,
    runKey: fixture.runKey,
    stage: fixture.stage,
    startedAt: new Date().toISOString(),
    workflowPath: `/workspace/automations/${fixture.runKey}.workflow.yml`,
    workflowName:
      typeof fixture.record?.workflowName === 'string'
        ? fixture.record.workflowName
        : typeof fixture.record?.displayName === 'string'
          ? fixture.record.displayName
          : fixture.runKey,
    ...(fixture.workflowDescription !== undefined ? { workflowDescription: fixture.workflowDescription } : {}),
    workspace: fixture.workspace,
    ...fixture.record,
    ...(ownerSessionId && env?.PO_SESSION_ID === undefined ? { env: { ...env, PO_SESSION_ID: ownerSessionId } } : {}),
  };
  writeWorkflowRun(homeDir, { ...fixture, record });
  fs.mkdirSync(workflowArtifactDir(homeDir, fixture), { recursive: true });
  if (existing !== undefined && existing.runId === existingRunId) {
    const fence = await store.currentActivation(homeDir, E2E_FIXTURE_OWNER);
    await store.updateRun({
      runId: existingRunId,
      expectedRevision: existing.revision,
      fence,
      lifecycle: fixture.stage === 'running' ? 'running' : fixture.stage === 'completed' ? 'completed' : 'failed',
      state: { ...existing.state, record },
    });
  } else {
    const admitted = await store.admitRun({
      authorityId: homeDir,
      workspaceId: fixture.workspace,
      runKey: fixture.runKey,
      runId: existingRunId,
      launcherSessionId: E2E_FIXTURE_OWNER,
      attemptId: existingRunId,
      requestHash: existingRunId,
      ownerSessionId,
      configuration: fixture.configuration ?? {},
      context: {},
      state: { record },
    });
    if (admitted.status !== 'admitted' || admitted.run === undefined)
      throw new Error(`Failed to admit workflow run fixture '${fixture.runKey}' (${admitted.status}).`);
    if (fixture.stage !== 'running') {
      const fence = await store.currentActivation(homeDir, E2E_FIXTURE_OWNER);
      await store.updateRun({
        runId: existingRunId,
        expectedRevision: admitted.run.revision,
        fence,
        lifecycle: fixture.stage === 'completed' ? 'completed' : 'failed',
        state: { record },
      });
    }
  }
  if (fixture.progress !== undefined) {
    for (const event of fixture.progress) {
      await store.appendEvent(existingRunId, { kind: PROGRESS_EVENT_KIND, payload: event });
    }
  }
  return { runId: existingRunId, record };
}

/** Moves a seeded workflow run between stage buckets on disk and updates its `po/db` record. */
export async function moveSeededWorkflowRun(
  store: WorkflowStoreHandle,
  homeDir: string,
  fixture: Pick<WorkflowRunFixture, 'workspace' | 'runKey'>,
  from: WorkflowStage,
  to: WorkflowStage,
  recordPatch: Record<string, unknown> = {},
): Promise<void> {
  moveWorkflowRun(homeDir, fixture, from, to, recordPatch);
  const latest = await store.latestRun({
    authorityId: homeDir,
    workspaceId: fixture.workspace,
    runKey: fixture.runKey,
  });
  if (latest === undefined) return;
  const currentRecord = (latest.state.record as Record<string, unknown> | undefined) ?? {};
  const fence = await store.currentActivation(homeDir, E2E_FIXTURE_OWNER);
  await store.updateRun({
    runId: latest.runId,
    expectedRevision: latest.revision,
    fence,
    lifecycle: to === 'running' ? 'running' : to === 'completed' ? 'completed' : 'failed',
    state: { ...latest.state, record: { ...currentRecord, stage: to, ...recordPatch } },
  });
}
