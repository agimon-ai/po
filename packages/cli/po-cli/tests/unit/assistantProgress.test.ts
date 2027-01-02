import { COORDINATOR_SESSION_PROVENANCE, type AssistantProgressInput } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProgressSources } from '../../src/builders/server/assistantProgress';
import { handleCoordinationRoutes } from '../../src/builders/server/headlessCoordinationRoutes';
import type { HeadlessRequestScope, HeadlessRequestState } from '../../src/builders/server/headlessServerState';

const chart = '/api/workspace-coordination';
const profile = '/api/profile-organization?name=dev&origin=personal&sourceId=files';
const identity = { name: 'dev', origin: 'personal', sourceId: 'files' };
function fixture() {
  const workspaceId = 'w';
  const common = { workspaceId, name: 'Same', sessionProvenance: COORDINATOR_SESSION_PROVENANCE };
  const positions = ['a', 'b'].map((holderSessionId) => ({
    workspaceId,
    holderSessionId,
    id: 'p' + holderSessionId,
    title: 'Same',
    tenure: 3,
    tenureOpen: true,
  }));
  const counts = { completedTasks: 2, verifiedRoutineCredits: 1 };
  const read = vi.fn(async (inputs: readonly AssistantProgressInput[]) => {
    const items = inputs.map((input) => ({
      ...input,
      kind: 'blocker' as const,
      id: input.sessionId,
      title: 'Review',
      details: [{ label: 'Destination', value: 'Public changelog' }],
      revision: 4,
      canResolve: true,
    }));
    return {
      coverage: 'complete' as const,
      items: [
        ...items,
        { ...items[0]!, tenureId: '2', id: 'stale' },
        { ...items[0]!, authorityPartition: 'wrong', id: 'private' },
      ],
    };
  });
  const empty = { read: async () => ({ coverage: 'complete' as const, items: [] }) };
  const sources: ProgressSources = {
    timeZone: () => 'Australia/Sydney',
    blockers: { read },
    approvals: empty,
    feedback: empty,
    tasks: {
      read: (inputs) =>
        inputs.map(() => ({
          coverage: 'complete',
          today: counts,
          thisWeek: counts,
          inProgress: 1,
          awaitingReturn: 1,
          overdue: 0,
          delegationSummaries: [{ taskId: '3', state: 'review_ready', title: 'Verify' }],
        })),
    },
  };
  const access = { current: true, relay: false };
  const options = {
    headlessHub: {
      workspaces: () => [{ id: workspaceId }],
      snapshot: () => [{ ...common, id: 'a' }],
      appliedProfile: () => identity,
    },
    positions: () => positions,
    workspaceCoordination: async () => ({ reviews: [], declarationErrors: new Map() }),
    progressSources: () => sources,
    positionResults: async () => [{ positionId: 'pa', health: 'unknown', measurementUnavailable: 1 }],
  };
  const state = {
    options,
    desktopAuthorized: () => true,
    sessionAccess: { current: () => access.current },
    dormant: () => [{ ...common, sessionId: 'b', appliedProfile: identity }],
  } as unknown as HeadlessRequestState;
  async function request(path: string) {
    let body = '';
    const refuse = vi.fn();
    await handleCoordinationRoutes(state, {
      url: new URL(path, 'http://localhost'),
      request: { method: 'GET' },
      actor: { kind: 'host' },
      reaches: () => true,
      relay: access.relay ? { workspace: () => true } : undefined,
      refuse,
      response: {
        setHeader: vi.fn(),
        writeHead: vi.fn(),
        once: vi.fn(),
        end: (s: string) => {
          body = s;
        },
      },
    } as unknown as HeadlessRequestScope);
    return { body, refuse, rows: body ? Object.values(JSON.parse(body).workspaces[0]).find(Array.isArray) : undefined };
  }
  return { request, read, sources, access, positions };
}

afterEach(() => vi.restoreAllMocks());
describe('owner progress', () => {
  it('uses one attributed batch on either route with identical windows, dormant restrictions and no internal keys', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
    const { request, read } = fixture();
    const a = await request(chart);
    const b = await request(profile);
    expect(read).toHaveBeenCalledTimes(2);
    expect(a.rows?.map((r) => r.progress)).toEqual(b.rows?.map((r) => r.progress));
    expect(a.rows?.[0].progress).toMatchObject({
      coverage: 'complete',
      timeZone: 'Australia/Sydney',
      today: { completedTasks: 2, verifiedRoutineCredits: 1 },
      outstanding: {
        actionableBlockers: 1,
        actionRefs: [
          {
            id: 'a',
            expectedRevision: 4,
            canResolve: true,
            details: [{ label: 'Destination', value: 'Public changelog' }],
          },
          { kind: 'delegation', taskId: '3' },
          { kind: 'measurement_unavailable', count: 1 },
        ],
      },
    });
    expect(a.rows?.[1].progress.outstanding).toMatchObject({
      actionableBlockers: 0,
      actionRefs: [{ id: 'b', canResolve: false }, { kind: 'delegation' }],
    });
    expect(a.body + b.body).not.toMatch(/authorityPartition|tenureId|stale|private/);
  });
  it.each([chart, profile])('skips relay and rechecks owner after async reads on %s', async (path) => {
    const { request, access, read } = fixture();
    access.relay = true;
    expect((await request(path)).body).not.toContain('progress');
    expect(read).not.toHaveBeenCalled();
    access.relay = false;
    read.mockImplementationOnce(async () => {
      access.current = false;
      return { coverage: 'complete', items: [] };
    });
    expect((await request(path)).refuse).toHaveBeenCalledWith(403, expect.any(String));
  });
  it('drops old tenures and distinguishes missing evidence from complete coverage', async () => {
    const { request, positions, read, sources } = fixture();
    read.mockImplementationOnce(async () => {
      positions[0]!.tenure++;
      throw Error('offline');
    });
    const { rows } = await request(chart);
    expect(rows?.[0].progress).toBeUndefined();
    expect(rows?.[1].progress.coverage).toBe('partial');
    delete sources.tasks;
    delete sources.approvals;
    delete sources.feedback;
    delete sources.blockers;
    expect((await request(chart)).rows?.[1].progress.coverage).toBe('unavailable');
  });
});
