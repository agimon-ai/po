import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkflowOperations } from '../../../src/services/workflowOperations';
import {
  readWorkflowChildStatus,
  summarizeWorkflowChildUsage,
} from '../../../src/services/workflowOperations/childStatus';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { parseWorkflowRunRecord } from '../../../src/services/workflowRuns';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-child-status-'));
  directories.push(directory);
  const home = join(directory, 'registry');
  const runtime = createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: {},
  });
  const registry = new WorkflowRegistryService(runtime, home);
  const handle = await registry.createRun({
    displayName: 'child status',
    dryRun: false,
    env: { PO_SESSION_ID: 'owner' },
    workflowPath: join(directory, 'test.yml'),
  });
  const parsed = parseWorkflowRunRecord(JSON.stringify(await registry.readRunRecordById(handle.runId)))!;
  const operations = createWorkflowOperations({
    runtime,
    sessionId: 'owner',
    dispatcher: false,
    assertAvailable: vi.fn(),
    waitForReadiness: async () => undefined,
    snapshot: async () => [{ ...parsed, registryHome: home }],
    controls: new Map(),
    ownHome: home,
    registries: async () => new Map([[registry, home]]),
    isLiveOwner: () => false,
    holdsRun: () => false,
    launch: async () => ({ message: 'unused' }),
    recover: async () => ({ message: 'unused' }),
    abandon: async () => undefined,
    evidenceRequested: vi.fn(),
  });
  const store = runtime.workflowStore!()!;
  /** Stores a lead as the engine would, its invocations as their own rows. */
  const writeLead = async ({ invocations = [], ...state }: Record<string, unknown> & { invocations?: unknown[] }) => {
    const current = await store.readLead(handle.runId, 'lead');
    await store.writeLead({
      runId: handle.runId,
      lead: 'lead',
      expectedRevision: current?.revision ?? 0,
      state,
      invocations: invocations as never,
    });
  };
  return { store, handle, operations, writeLead };
}

function lead() {
  const invocation = (id: string, costUsd: number) => ({
    invocationId: id,
    job: 'review',
    state: 'completed' as const,
    sessionIds: [`session-${id}`],
    startedAt: '2026-01-01T00:00:00Z',
    endedAt: '2026-01-01T00:00:01Z',
    usage: { tokens: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, total: 5 }, costUsd, toolCount: 1 },
  });
  const first = invocation('first', 0.1);
  return {
    version: 1,
    revision: 'definition',
    lead: 'lead',
    generation: 'generation',
    continuations: 1,
    maxContinuations: 3,
    accepted: true,
    notifiedInvocations: [],
    definitions: { quality: { description: 'Check quality.', verifiedBy: 'review' } },
    criteria: {
      quality: { status: 'checked', invocationId: 'second', manifest: { 'secret-artifact.md': 'body-hash' } },
    },
    invocations: [first, invocation('second', 0.2), first],
  };
}

describe('workflow parent child status', () => {
  it('links two independent child sessions and counts invocation usage only once', async () => {
    const { store, handle, operations, writeLead } = await fixture();
    await writeLead(lead());
    const view = await operations.status({ runKey: handle.runKey, workspace: handle.workspace });
    expect(view.children?.[0]).toMatchObject({
      lead: 'lead',
      continuations: 1,
      maxContinuations: 3,
      criteria: [{ key: 'quality', verifiedBy: 'review', status: 'checked', invocationId: 'second' }],
      invocations: expect.arrayContaining([
        expect.objectContaining({ invocationId: 'first', sessionIds: ['session-first'] }),
        expect.objectContaining({ invocationId: 'second', sessionIds: ['session-second'] }),
      ]),
    });
    expect(view.children?.[0]?.invocations).toHaveLength(2);
    expect(view.childUsage).toMatchObject({
      invocationCount: 2,
      tokensKnown: 2,
      costKnown: 2,
      toolCountKnown: 2,
      tokens: { input: 4, output: 6, total: 10 },
      toolCount: 2,
    });
    expect(view.childUsage?.costUsd).toBeCloseTo(0.3);
    expect(JSON.stringify(view.children)).not.toContain('secret-artifact');
    expect(await readWorkflowChildStatus(store, handle.runId)).toEqual(
      expect.objectContaining({ childUsage: view.childUsage }),
    );
    expect(
      await operations.runAction({ action: 'status', runKey: handle.runKey, workspace: handle.workspace }),
    ).toMatchObject({ childUsage: view.childUsage });
  });

  it('keeps an aggregate unknown when one invocation has unknown cost or tokens', async () => {
    const { store, handle, writeLead } = await fixture();
    const data = lead();
    await writeLead({
      ...data,
      invocations: data.invocations.map((value, index) =>
        index === 1 ? { ...value, usage: { toolCount: 1 } } : value,
      ),
    });
    const view = await readWorkflowChildStatus(store, handle.runId);
    expect(view?.childUsage).toEqual({
      complete: false,
      invocationCount: 2,
      tokensKnown: 1,
      costKnown: 1,
      toolCountKnown: 2,
      toolCount: 2,
    });
    expect(view?.childUsage.costUsd).toBeUndefined();
    expect(view?.childUsage.tokens).toBeUndefined();
    expect(summarizeWorkflowChildUsage([])).toEqual({
      complete: false,
      invocationCount: 0,
      tokensKnown: 0,
      costKnown: 0,
      toolCountKnown: 0,
    });
  });

  it('does not manufacture child work for a run with no managed leads', async () => {
    const { store, handle, operations } = await fixture();
    expect(await readWorkflowChildStatus(store, handle.runId)).toBeUndefined();
    expect(await operations.status({ runKey: handle.runKey, workspace: handle.workspace })).not.toHaveProperty(
      'children',
    );
  });

  it('reports corruption and identity mismatches rather than successful empty child state', async () => {
    const { store, handle, writeLead } = await fixture();
    await writeLead({ version: 2, lead: 'lead' });
    expect(await readWorkflowChildStatus(store, handle.runId)).toMatchObject({
      children: [],
      childStatusErrors: [{ lead: 'lead', message: expect.stringContaining('corrupt') }],
      childUsage: { complete: false },
    });
    await writeLead({ ...lead(), lead: 'other' });
    expect((await readWorkflowChildStatus(store, handle.runId))?.childStatusErrors).toHaveLength(1);
  });
});
