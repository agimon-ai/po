import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createWorkflowHost,
  PO_WORKFLOW_HOST_SERVICE,
  readBoundWorkflowHost,
} from '../../../src/services/workflowHost';
import {
  createWorkflowHost as createEdgeWorkflowHost,
  readBoundWorkflowHost as readEdgeBoundWorkflowHost,
} from '../../../src/services/workflowHost/index.edge';
import type { WorkflowDurableHost, WorkflowHost, WorkflowHostOwner } from '../../../src/services/workflowHost/type';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

let directory: string;
let host: WorkflowHost;
const testPlatform = createNodePlatform();
beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(join(tmpdir(), 'workflow-host-'));
  host = createWorkflowHost({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    environment: {},
    fs: testPlatform.env(directory),
    path: testPlatform.path,
    hostRuntime: testPlatform.hostRuntime,
    hostProcess: testPlatform.hostProcess,
    hostNetwork: testPlatform.hostNetwork,
    hostTerminal: testPlatform.hostTerminal,
    moduleLoader: testPlatform.moduleLoader,
  });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('native workflow host safety', () => {
  it('keeps host reads optional and fresh while filtering factory-created native hosts', () => {
    let bound: WorkflowHost | undefined;
    const resolve = vi.fn(() => bound);
    const context = { resolve } as unknown as Pick<PoServerScopeService, 'resolve'>;
    expect(readBoundWorkflowHost(context)).toBeUndefined();
    expect(readEdgeBoundWorkflowHost(context)).toBeUndefined();
    // Reads go through the host contract, by its canonical id.
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ key: PO_WORKFLOW_HOST_SERVICE }));

    bound = createEdgeWorkflowHost({ cwd: directory, homeDirectory: directory, environment: {} });
    expect(readBoundWorkflowHost(context)).toBe(bound);
    expect(readEdgeBoundWorkflowHost(context)).toBe(bound);

    bound = host;
    expect(readBoundWorkflowHost(context)).toBeUndefined();
    expect(readEdgeBoundWorkflowHost(context)).toBe(host);
    bound = undefined;
    expect(readBoundWorkflowHost(context)).toBeUndefined();
    expect(readEdgeBoundWorkflowHost(context)).toBeUndefined();
  });

  it.each([undefined, 'ENOENT', 'EACCES'])('selects an executable workflow shell (%s)', (code) => {
    const assertExecutable = vi.fn(() => {
      if (code) throw Object.assign(new Error('zsh is unavailable'), { code });
    });
    const selected = createWorkflowHost({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      environment: {},
      hostProcess: testPlatform.hostProcess,
      hostRuntime: {
        ...testPlatform.hostRuntime,
        privateSpoolFiles: {
          ...testPlatform.privateSpoolFiles,
          assertExecutable,
        },
      },
    });
    expect(selected.shellPath).toBe(code ? '/bin/sh' : '/bin/zsh');
    expect(assertExecutable).toHaveBeenCalledWith('/bin/zsh');
  });

  it('creates exclusive private files and never overwrites an existing owner', async () => {
    const path = join(directory, 'claim');
    await host.writeExclusive(path, 'first');
    await expect(host.writeExclusive(path, 'second')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(path, 'utf8')).toBe('first');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('publishes by hardlink without replacing a competing publication', async () => {
    const source = join(directory, 'candidate');
    const target = join(directory, 'published');
    await writeFile(source, 'first');
    await host.publishExclusive(source, target);
    expect((await stat(source)).ino).toBe((await stat(target)).ino);
    const competitor = join(directory, 'competitor');
    await writeFile(competitor, 'second');
    await expect(host.publishExclusive(competitor, target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(target, 'utf8')).toBe('first');
  });

  it('serializes recovery claimants until the lock owner releases', async () => {
    const path = join(directory, 'run.json');
    await writeFile(path, '{}');
    const release = await host.acquireRecoveryLock(path, { retries: 0 });
    try {
      await expect(host.acquireRecoveryLock(path, { retries: 0 })).rejects.toMatchObject({ code: 'ELOCKED' });
    } finally {
      await release();
    }
    await (
      await host.acquireRecoveryLock(path, { retries: 0 })
    )();
  });

  it('rejects symlink exports and pins reads to the opened artifact identity', async () => {
    const path = join(directory, 'artifact');
    await writeFile(path, 'original');
    const alias = join(directory, 'alias');
    await symlink(path, alias);
    expect(await host.openArtifact(alias)).toBeUndefined();
    const file = await host.openArtifact(path);
    expect(file).toBeDefined();
    try {
      expect(new TextDecoder().decode(await file!.readRange(0, 7))).toBe('original');
      expect(await file!.readRange(-1, 1)).toBeUndefined();
      await rename(path, join(directory, 'old-artifact'));
      await writeFile(path, 'replaced');
      const bytes = await file!.readRange(0, 7);
      expect(bytes === undefined || new TextDecoder().decode(bytes) === 'original').toBe(true);
    } finally {
      await file!.close();
    }
  });

  it('rejects an artifact changed after admission', async () => {
    const path = join(directory, 'artifact');
    await writeFile(path, 'first');
    const file = await host.openArtifact(path);
    try {
      await writeFile(path, 'changed and longer');
      expect(await file!.readRange(0, 4)).toBeUndefined();
    } finally {
      await file!.close();
    }
  });

  it('delegates durable operations to a fenced owner, never native processes', async () => {
    let current: WorkflowHostOwner = { token: 'first', generation: 1 };
    const files = new Map<string, string | Uint8Array>([['source', 'value']]);
    const locks = new Map<string, WorkflowHostOwner>();
    const bind = (owner: WorkflowHostOwner) => {
      const assertOwnership = () => {
        if (owner.token !== current.token || owner.generation !== current.generation)
          throw new Error('Stale workflow owner');
      };
      const durable: WorkflowDurableHost = {
        owner,
        assertOwnership,
        isOwnerAlive: (candidate) => candidate.token === current.token && candidate.generation === current.generation,
        openArtifact: vi.fn(async () => undefined),
        writeExclusive: async (path, content) => {
          assertOwnership();
          if (files.has(path)) throw Object.assign(new Error('Exists'), { code: 'EEXIST' });
          files.set(path, content);
        },
        publishExclusive: async (source, destination) => {
          assertOwnership();
          if (!files.has(source)) throw new Error('Missing source');
          await durable.writeExclusive(destination, files.get(source)!);
        },
        acquireRecoveryLock: async (path) => {
          assertOwnership();
          if (locks.has(path) && durable.isOwnerAlive(locks.get(path)!))
            throw Object.assign(new Error('Claimed'), { code: 'ELOCKED' });
          locks.set(path, owner);
          return async () => {
            assertOwnership();
            if (locks.get(path) !== owner) throw new Error('Claim changed');
            locks.delete(path);
          };
        },
      };
      return createEdgeWorkflowHost({
        cwd: directory,
        homeDirectory: directory,
        environment: {},
        durable,
      });
    };
    const first = bind(current);
    await first.publishExclusive('source', 'published');
    await expect(first.publishExclusive('source', 'published')).rejects.toMatchObject({ code: 'EEXIST' });
    const release = await first.acquireRecoveryLock('claim', {});
    await expect(first.acquireRecoveryLock('claim', {})).rejects.toMatchObject({ code: 'ELOCKED' });
    current = { token: 'second', generation: 2 };
    const second = bind(current);
    const releaseSecond = await second.acquireRecoveryLock('claim', {});
    await expect(first.publishExclusive('source', 'stale')).rejects.toThrow('Stale workflow owner');
    await expect(release()).rejects.toThrow('Stale workflow owner');
    await expect(second.acquireRecoveryLock('claim', {})).rejects.toMatchObject({ code: 'ELOCKED' });
    expect(files.has('stale')).toBe(false);
    await releaseSecond();
    expect(await second.openArtifact('artifact')).toBeUndefined();
    expect(() => second.createTerminal()).toThrow('does not support');
  });

  it('tracks durable registry ownership without probing PID liveness', async () => {
    let generation = 1;
    let unfinished: string | undefined;
    const durable: WorkflowDurableHost = {
      owner: { token: 'session', generation },
      assertOwnership: () => {
        if (generation !== durable.owner.generation) throw new Error('Stale workflow owner');
      },
      isOwnerAlive: (owner) => owner.token === 'session' && owner.generation === generation,
      openArtifact: host.openArtifact,
      writeExclusive: host.writeExclusive,
      publishExclusive: host.publishExclusive,
      acquireRecoveryLock: host.acquireRecoveryLock,
      interruptionReason: (runKey) => (runKey === unfinished ? 'This step may have executed.' : undefined),
    };
    const signal = vi.fn(() => {
      throw new Error('No PID on edge');
    });
    const runtime = createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
      workflowHost: { ...host, durable, signal },
    });
    const registry = new WorkflowRegistryService(runtime, join(directory, 'registry'));
    const run = await registry.createRun({ displayName: 'Durable', dryRun: false, workflowPath: '/workflow.yml' });
    const record = await registry.readRunRecordById(run.runId);
    expect(record.hostOwner).toEqual(durable.owner);
    expect(record.pid).toBeUndefined();
    expect((await registry.listRuns())[0]?.stale).not.toBe(true);
    const failed = await registry.createRun({ displayName: 'Recovery', dryRun: false, workflowPath: '/workflow.yml' });
    await registry.finalizeRun(failed, { stage: 'error', outcome: 'interrupted', exitCode: 130 });
    const claim = await registry.claimRunRecovery(failed.workspace, failed.runKey);
    expect(claim.hostOwner).toEqual(durable.owner);
    expect(claim.pid).toBeUndefined();
    await expect(registry.claimRunRecovery(failed.workspace, failed.runKey)).rejects.toThrow('already claimed');
    await registry.adoptRunRecoveryClaim(failed.workspace, failed.runKey, claim.claimId);
    await expect(registry.claimRunRecovery(failed.workspace, failed.runKey)).rejects.toThrow('already claimed');
    unfinished = run.runKey;
    generation = 2;
    // The restarted host names the step it cannot vouch for, not a missing process id.
    expect((await registry.listRuns()).find((candidate) => candidate.runId === run.runId)).toMatchObject({
      stale: true,
      staleReason: 'This step may have executed.',
    });
    expect(signal).not.toHaveBeenCalled();
  });

  it('fails closed on edge instead of approximating exclusive publication or native processes', async () => {
    const edge = createEdgeWorkflowHost({ cwd: directory, homeDirectory: directory, environment: {} });
    expect(() => edge.writeExclusive(join(directory, 'claim'), 'value')).toThrow('does not support');
    expect(() => edge.publishExclusive('source', 'target')).toThrow('does not support');
    expect(() => edge.openArtifact('artifact')).toThrow('does not support');
    expect(() => edge.createTerminal()).toThrow('does not support');
  });
});
