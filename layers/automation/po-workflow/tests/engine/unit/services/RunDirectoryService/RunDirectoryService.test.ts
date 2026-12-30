import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunDirectory } from '../../../../../src/schemas/workflowEngine';
import { RunDirectoryService } from '../../../../../src/services/RunDirectoryService';
import type { WorkflowContentRun } from '../../../../../src/services/workflowContent/type';
import type { WorkflowStorePort } from '../../../../../src/services/workflowStore/type';
import { createTestWorkflowRuntime, createTestWorkflowStore } from '../../../../helpers/workflowRuntime';

const declaration: RunDirectory = {
  description: 'Development handoff files.',
  entries: [
    { path: 'intake', kind: 'directory', description: 'Resolved intake context.' },
    {
      path: 'intake/target.json',
      kind: 'file',
      description: 'Normalized target.',
      'produced-by': ['context-intake'],
      'initial-content': '{}\n',
    },
    {
      path: 'handoff.md',
      kind: 'file',
      description: 'Current handoff.',
      'produced-by': ['context-intake'],
    },
  ],
};

function createRuntime(workflowStore: WorkflowStorePort) {
  return createTestWorkflowRuntime({
    cwd: tmpdir(),
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: {},
    workflowStore,
  });
}

/** Writes are sealed in an admitted run's lineage. */
async function admittedRun(store: WorkflowStorePort, runDir: string): Promise<WorkflowContentRun> {
  const admitted = await store.admitRun({
    authorityId: 'session-a',
    workspaceId: 'default',
    runKey: 'dev',
    launcherSessionId: 'launcher',
    attemptId: 'attempt-1',
    requestHash: 'hash-1',
    ownerSessionId: 'owner',
    configuration: {},
  });
  if (admitted.status !== 'admitted') throw new Error('Expected admission.');
  return { runId: admitted.run.runId, runDir };
}

describe('RunDirectoryService', () => {
  const temporaryDirectories: string[] = [];
  let service: RunDirectoryService;
  let runDir: string;
  let run: WorkflowContentRun;

  beforeEach(async () => {
    vi.clearAllMocks();
    const store = createTestWorkflowStore();
    service = new RunDirectoryService(createRuntime(store));
    runDir = await mkdtemp(resolve(tmpdir(), 'workflow-run-directory-'));
    temporaryDirectories.push(runDir);
    run = await admittedRun(store, runDir);
  });

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it('fingerprints raw bytes without decoding them as text', async () => {
    await writeFile(resolve(runDir, 'binary'), Uint8Array.of(0, 255, 128));
    expect(await service.snapshotStepArtifacts(runDir, ['binary'])).toEqual([
      { path: 'binary', fingerprint: 'f742b965f156c10374bc23aea96e3a8aff8facd6fc079defeaa30219ad86f211' },
    ]);
  });

  it('materializes declared directories and seeded files', async () => {
    await service.materialize(runDir, declaration);

    expect(existsSync(resolve(runDir, 'intake'))).toBe(true);
    await expect(readFile(resolve(runDir, 'intake/target.json'), 'utf-8')).resolves.toBe('{}\n');
    await expect(readFile(resolve(runDir, 'handoff.md'), 'utf-8')).resolves.toBe('');
  });

  it('preserves existing files during resume materialization', async () => {
    await service.materialize(runDir, declaration);
    await writeFile(resolve(runDir, 'handoff.md'), 'existing handoff\n', 'utf-8');

    await service.materialize(runDir, declaration);

    await expect(readFile(resolve(runDir, 'handoff.md'), 'utf-8')).resolves.toBe('existing handoff\n');
  });

  it('does not materialize declared entries during a dry run', async () => {
    await service.materialize(runDir, declaration, true);

    expect(existsSync(resolve(runDir, 'intake'))).toBe(false);
    expect(existsSync(resolve(runDir, 'handoff.md'))).toBe(false);
  });

  it('reports initial and populated file states without failing', async () => {
    await service.materialize(runDir, declaration);
    let inspection = await service.inspect(runDir, declaration, { jobName: 'context-intake' });
    expect(inspection.entries.find((entry) => entry.path === 'intake/target.json')?.status).toBe('initial');

    await writeFile(resolve(runDir, 'intake/target.json'), '{"id":"task-1"}\n', 'utf-8');
    inspection = await service.inspect(runDir, declaration, { jobName: 'context-intake' });

    expect(inspection.entries.find((entry) => entry.path === 'intake/target.json')?.status).toBe('populated');
  });

  it('records which job and step wrote each entry: new content, the same content again, or removal', async () => {
    await service.materialize(runDir, declaration);
    const { entries } = declaration;
    const handoff = resolve(runDir, 'handoff.md');

    // The run directory as created is nobody's write.
    const baseline = await service.recordWrites(run, entries);
    expect(baseline.map((record) => [record.path, record.job])).toEqual([
      ['intake', undefined],
      ['intake/target.json', undefined],
      ['handoff.md', undefined],
    ]);
    await expect(service.recordWrites(run, entries, { job: 'context-intake', step: 'Intake' })).resolves.toEqual(
      baseline,
    );

    await writeFile(handoff, '# Handoff\n', 'utf-8');
    let records = await service.recordWrites(run, entries, { job: 'context-intake', step: 'Intake', jobId: 'j1' });
    expect(records.slice(baseline.length)).toEqual([
      expect.objectContaining({ path: 'handoff.md', job: 'context-intake', step: 'Intake', jobId: 'j1' }),
    ]);
    const written = records.at(-1);

    // Writing the same content again is still a write, told apart by its time.
    await writeFile(handoff, '# Handoff\n', 'utf-8');
    const later = new Date(Date.now() + 5_000);
    await utimes(handoff, later, later);
    records = await service.recordWrites(run, entries, { job: 'develop', step: 'Develop' });
    expect(records.at(-1)).toMatchObject({ path: 'handoff.md', job: 'develop', sha: written?.sha });

    await rm(handoff);
    records = await service.recordWrites(run, entries, { job: 'review', step: 'Review' });
    expect(records.at(-1)).toMatchObject({ path: 'handoff.md', job: 'review', sha: 'missing' });

    // Each write is an immutable version in the store, its bytes sealed beside the run.
    expect(records).toHaveLength(6);
    await expect(service.readWrites(run.runId)).resolves.toEqual(records);
    await expect(readFile(resolve(runDir, `.workflow/versions/handoff.md/2-${written?.sha}`), 'utf-8')).resolves.toBe(
      '# Handoff\n',
    );
    expect(existsSync(resolve(runDir, 'writes.ndjson'))).toBe(false);
  });

  it('records one change once when the steps of a parallel group finish together', async () => {
    await service.materialize(runDir, declaration);
    await service.recordWrites(run, declaration.entries);
    await writeFile(resolve(runDir, 'handoff.md'), 'both\n', 'utf-8');

    await Promise.all([
      service.recordWrites(run, declaration.entries, { job: 'check', step: 'Lint' }),
      service.recordWrites(run, declaration.entries, { job: 'check', step: 'Test' }),
    ]);

    const handoffWrites = (await service.readWrites(run.runId)).filter((record) => record.path === 'handoff.md');
    expect(handoffWrites.map((record) => record.job)).toEqual([undefined, 'check']);
  });

  it('reports missing, empty, and unchanged step artifacts until they are updated', async () => {
    await service.materialize(runDir, declaration);
    await writeFile(resolve(runDir, 'existing.md'), 'before\n', 'utf-8');
    const snapshots = await service.snapshotStepArtifacts(runDir, ['missing.md', 'handoff.md', 'existing.md']);

    await expect(service.findStepArtifactWarnings(runDir, snapshots)).resolves.toEqual([
      { path: 'missing.md', status: 'missing' },
      { path: 'handoff.md', status: 'empty' },
      { path: 'existing.md', status: 'unchanged' },
    ]);

    await writeFile(resolve(runDir, 'missing.md'), 'created\n', 'utf-8');
    await writeFile(resolve(runDir, 'handoff.md'), 'written\n', 'utf-8');
    await writeFile(resolve(runDir, 'existing.md'), 'after\n', 'utf-8');

    await expect(service.findStepArtifactWarnings(runDir, snapshots)).resolves.toEqual([]);
  });

  it("holds a job's output until anything about it changed since the attempt began, removal included", async () => {
    await service.materialize(runDir, declaration);
    const baseline = await service.recordWrites(run, declaration.entries);
    const outputOf = (path: string) => {
      const state = baseline.find((record) => record.path === path);
      return { path, job: 'context-intake', fingerprint: state?.sha, mtimeMs: state?.mtimeMs };
    };
    const outputs = [
      { ...outputOf('handoff.md'), description: 'Current handoff.' },
      { ...outputOf('intake'), kind: 'directory' as const },
    ];

    await expect(service.findStepArtifactWarnings(runDir, outputs)).resolves.toEqual([
      { path: 'handoff.md', status: 'unchanged', description: 'Current handoff.' },
      { path: 'intake', status: 'unchanged' },
    ]);

    // Removing a file is the job's write too, as for a marker a job must not leave behind.
    await rm(resolve(runDir, 'handoff.md'));
    // A directory is written once its listing changes.
    await writeFile(resolve(runDir, 'intake', 'result.json'), '{}', 'utf-8');
    await expect(service.findStepArtifactWarnings(runDir, outputs)).resolves.toEqual([]);
  });

  it('formats descriptions and the refresh command for agent guidance', async () => {
    await service.materialize(runDir, declaration);
    const inspection = await service.inspect(runDir, declaration, { jobName: 'context-intake' });

    const text = service.formatInspection(inspection);

    expect(text).toContain('Development handoff files.');
    expect(text).toContain('intake/target.json');
    expect(text).not.toContain('workflow-mcp');
    expect(text).toContain('or the job fails. Each write is sealed as an immutable version');
  });
});
