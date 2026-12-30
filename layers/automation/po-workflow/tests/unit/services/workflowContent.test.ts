import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPoDb } from '@agimon-ai/po-db';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkflowContentService } from '../../../src/services/workflowContent';
import { createWorkflowHost } from '../../../src/services/workflowHost';
import { openWorkflowStore } from '../../helpers/workflowDatabase';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(maxFileBytes?: number | ((target: string) => number)) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-content-'));
  roots.push(root);
  const runDir = join(root, 'run');
  await mkdir(runDir, { recursive: true });
  const store = await openWorkflowStore({
    db: createPoDb({ database: await openNodeSqliteDatabase(':memory:') }),
  });
  const admitted = await store.admitRun({
    authorityId: 'session-a',
    workspaceId: 'default',
    runKey: 'blog',
    launcherSessionId: 'launcher',
    attemptId: 'attempt-1',
    requestHash: 'hash-1',
    ownerSessionId: 'owner',
    configuration: {},
  });
  if (admitted.status !== 'admitted') throw new Error('Expected admission.');
  const platform = createNodePlatform({ homeDirectory: root, temporaryDirectory: root });
  const host = createWorkflowHost({
    cwd: root,
    environment: {},
    homeDirectory: root,
    temporaryDirectory: root,
    fs: platform.env(root),
    path: platform.path,
    hostRuntime: platform.hostRuntime,
    hostProcess: platform.hostProcess,
    hostNetwork: platform.hostNetwork,
    hostTerminal: platform.hostTerminal,
    moduleLoader: platform.moduleLoader,
  });
  const runtime = createTestWorkflowRuntime({
    cwd: root,
    homeDirectory: root,
    temporaryDirectory: root,
    baseEnvironment: {},
    workflowStore: store,
    workflowHost:
      maxFileBytes === undefined
        ? host
        : { ...host, maxFileBytes: typeof maxFileBytes === 'number' ? () => maxFileBytes : maxFileBytes },
  });
  const run = { runId: admitted.run.runId, runDir };
  return { content: new WorkflowContentService(runtime), store, run, runDir };
}

const draft = { path: 'draft.md', kind: 'file' as const };

describe('WorkflowContentService', () => {
  it('seals changed bytes as immutable versions and skips unchanged entries', async () => {
    const { content, run, runDir } = await setup();
    await writeFile(join(runDir, 'draft.md'), 'one');
    expect(await content.folderFingerprint(runDir)).toBe(
      '56c063bc4397fdd43f1b0f082635a47ace75d22a282352be5baa6ebe310fb73b',
    );
    const [first] = await content.seal(run, [draft], { job: 'write', step: 'draft' });
    expect(first).toMatchObject({ seq: 1, size: 3, writer: { job: 'write', step: 'draft' } });
    expect(first.sha).toBe('7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed');
    expect(first.objectKey).toBe(`.workflow/versions/draft.md/1-${first.sha}`);
    expect(await content.seal(run, [draft])).toEqual([]);

    await writeFile(join(runDir, 'draft.md'), 'two');
    const [second] = await content.seal(run, [draft], { job: 'review' });
    expect(second.seq).toBe(2);
    expect(new TextDecoder().decode(await content.read(runDir, first))).toBe('one');
    expect(await readFile(join(runDir, second.objectKey!), 'utf8')).toBe('two');
    expect((await content.history(run.runId, 'draft.md')).map((version) => version.seq)).toEqual([1, 2]);
  });

  it('records a removal as a version without bytes', async () => {
    const { content, run, runDir } = await setup();
    await writeFile(join(runDir, 'draft.md'), 'one');
    await content.seal(run, [draft]);
    await rm(join(runDir, 'draft.md'));
    const [removed] = await content.seal(run, [draft]);
    expect(removed).toMatchObject({ seq: 2, sha: 'missing' });
    expect(removed.objectKey).toBeUndefined();
    expect(await content.read(runDir, removed)).toBeUndefined();
  });

  it('refuses a version over the host limit without writing anything', async () => {
    const { content, store, run, runDir } = await setup(2);
    await writeFile(join(runDir, 'draft.md'), 'too large');
    await expect(content.seal(run, [draft])).rejects.toMatchObject({ code: 'WORKFLOW_CONTENT_TOO_LARGE' });
    expect(await store.listArtifactHeads(run.runId)).toEqual([]);
  });

  it('applies the limit of the store a version is routed to', async () => {
    // An R2-routed version root takes the whole-file limit; an unrouted one keeps the row limit.
    const { content, run, runDir } = await setup((target) => (target.includes('/.workflow/versions/large/') ? 64 : 4));
    await mkdir(join(runDir, 'large'));
    await writeFile(join(runDir, 'large/clip.bin'), 'x'.repeat(32));
    const [routed] = await content.seal(run, [{ path: 'large/clip.bin', kind: 'file' }]);
    expect(routed).toMatchObject({ seq: 1, size: 32 });
    await writeFile(join(runDir, 'draft.md'), 'x'.repeat(32));
    await expect(content.seal(run, [draft])).rejects.toMatchObject({ code: 'WORKFLOW_CONTENT_TOO_LARGE' });
  });

  it('leaves only an unreferenced object when it crashes between upload and compare-and-set', async () => {
    const { content, store, run, runDir } = await setup();
    await writeFile(join(runDir, 'draft.md'), 'one');
    const commit = store.commitArtifactVersion.bind(store);
    store.commitArtifactVersion = async () => {
      throw new Error('host lost');
    };
    await expect(content.seal(run, [draft])).rejects.toThrow('host lost');
    expect(await store.listArtifactHeads(run.runId)).toEqual([]);
    expect(await readdir(join(runDir, '.workflow/versions/draft.md'))).toHaveLength(1);

    store.commitArtifactVersion = commit;
    const [sealed] = await content.seal(run, [draft]);
    expect(sealed).toMatchObject({ seq: 1 });
    expect(new TextDecoder().decode(await content.read(runDir, sealed))).toBe('one');
  });

  it('fingerprints a folder by every nested file, so a deep edit seals a new version', async () => {
    const { content, run, runDir } = await setup();
    await mkdir(join(runDir, 'pack/inner'), { recursive: true });
    await writeFile(join(runDir, 'pack/inner/a.md'), 'one');
    const folder = { path: 'pack', kind: 'directory' as const };
    const [first] = await content.seal(run, [folder]);
    await writeFile(join(runDir, 'pack/inner/a.md'), 'two');
    const [second] = await content.seal(run, [folder]);
    expect(second).toMatchObject({ seq: 2 });
    expect(second.sha).not.toBe(first.sha);
    expect(second.objectKey).toBeUndefined();
  });

  it('sweeps unreferenced bytes, keeps pinned versions and tombstones the rest', async () => {
    const { content, store, run, runDir } = await setup();
    const versions = [];
    for (const text of ['one', 'two', 'three']) {
      await writeFile(join(runDir, 'draft.md'), text);
      versions.push(...(await content.seal(run, [draft])));
    }
    await store.pinArtifactVersions([{ versionId: versions[1].versionId, kind: 'verdict', owner: 'criterion' }]);
    expect((await content.sweep(run)).map((version) => version.versionId)).toEqual([versions[0].versionId]);
    await expect(readFile(join(runDir, versions[0].objectKey!))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(content.read(runDir, (await store.readArtifactVersion(versions[0].versionId))!)).rejects.toMatchObject(
      {
        code: 'WORKFLOW_CONTENT_UNAVAILABLE',
      },
    );
    expect(new TextDecoder().decode(await content.read(runDir, versions[1]))).toBe('two');
    expect(await content.sweep(run)).toEqual([]);
  });

  it('refuses paths outside the run directory', async () => {
    const { content, run } = await setup();
    await expect(content.seal(run, [{ path: '../escape.md', kind: 'file' }])).rejects.toThrow('Unsafe');
  });
});
