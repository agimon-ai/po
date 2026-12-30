import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostRuntimeState } from '../src/app/hostRuntimes';
import {
  offlineCoordination,
  readCoordination,
  type Review,
  reviewChange,
  reviewForWorkspace,
  reviewsNeedingAttention,
  seatImpact,
  syncCoordinationAdmissions,
  writeReviewedRole,
} from '../src/app/orgChart';
import { apiTransportForHost } from '../src/services/apiTransport';
import { currentSession, type TrustedSession } from '../src/services/deviceTrust';

vi.mock('@react-navigation/native', () => ({}));
vi.mock('react-native', () => ({}));
vi.mock('../src/services/apiTransport', () => ({ apiTransportForHost: vi.fn() }));
vi.mock('../src/services/cloudHosts', () => ({ isCloudHost: () => false }));
vi.mock('../src/services/deviceTrust', () => ({ currentSession: vi.fn() }));

const saved: Review = {
  coordinatorWorkspaceId: 'platform',
  root: '/work/platform',
  pinnedMemberIds: ['build', 'docs'],
  proposedMemberIds: ['build', 'release'],
  permittedActions: { approve: true, clear: true },
  unavailableWorkspaceIds: [],
  approvePreview: [
    { workspaceId: 'build', status: 'active', coordinatorWorkspaceId: 'platform' },
    { workspaceId: 'release', status: 'suspended' },
    { workspaceId: 'docs', status: 'implicit-home' },
  ],
  clearPreview: [
    { workspaceId: 'build', status: 'suspended' },
    { workspaceId: 'docs', status: 'implicit-home' },
  ],
  reviewToken: '"outcome-token"',
};

describe('phone workspace coordination', () => {
  it('links settings to the saved review and clears only coordination with the exact token', () => {
    const found = reviewForWorkspace(
      { revision: 1, homeSeat: { status: 'unassigned' }, workspaces: [], reviews: [saved] },
      'build',
    );
    expect(found).toBe(saved);
    expect(found && reviewChange(found, 'clear', saved.reviewToken)).toEqual({
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '"outcome-token"' },
      body: '{"coordination":null}',
    });
  });

  it('does not produce a clear request after Cancel or after the confirmation token changes', () => {
    expect(reviewChange(saved, 'clear')).toBeUndefined();
    expect(reviewChange({ ...saved, reviewToken: '"new-outcome"' }, 'clear', saved.reviewToken)).toBeUndefined();
  });

  it('surfaces pending reviews on Home but not a matching approval', () => {
    const settled = { ...saved, proposedMemberIds: ['docs', 'build'] };
    const topology = {
      revision: 1,
      homeSeat: { status: 'unassigned' as const },
      workspaces: [],
      reviews: [saved, settled],
    };
    expect(reviewsNeedingAttention(topology)).toEqual([saved]);
  });

  it('submits only the exact proposed member IDs', () => {
    expect(reviewChange(saved, 'approve')?.body).toEqual('{"coordination":{"members":["build","release"]}}');
  });

  it('keeps unavailable approval read only while allowing an authorized clear', () => {
    const unavailable: Review = {
      ...saved,
      unavailableWorkspaceIds: ['release'],
      unresolvedError: 'Unavailable',
      permittedActions: { approve: false, clear: true },
    };
    expect(reviewChange(unavailable, 'approve')).toBeUndefined();
    expect(reviewChange(unavailable, 'clear', saved.reviewToken)).toBeDefined();
    expect(
      reviewChange({ ...unavailable, permittedActions: { approve: false, clear: false } }, 'clear', saved.reviewToken),
    ).toBeUndefined();
    expect(reviewChange({ ...saved, reviewToken: 'unquoted' }, 'clear', saved.reviewToken)).toBeUndefined();
  });
});

const paired: HostRuntimeState = {
  status: 'connected',
  host: {
    id: 'studio',
    label: 'Studio',
    origin: 'https://studio.test',
    trustedDeviceId: 'phone',
    signer: { publicKey: 'host', revision: 1 },
  },
};
const offline: HostRuntimeState = { ...paired, status: 'disconnected' };
const topology = {
  revision: 4,
  homeSeat: { status: 'unassigned' as const },
  workspaces: [
    {
      id: 'platform',
      available: true,
      seat: { status: 'dormant' as const, sessionId: 'rowan', name: 'Rowan' },
      reporting: { status: 'implicit-home' as const },
      declarationError: 'Owner only',
    },
    {
      id: 'build',
      available: true,
      seat: { status: 'unassigned' as const },
      reporting: { status: 'approved' as const, coordinatorWorkspaceId: 'platform' },
    },
  ],
  reviews: [saved],
};

async function confirmTopology() {
  vi.mocked(currentSession).mockReturnValue({ hostId: 'studio' } as TrustedSession);
  vi.mocked(apiTransportForHost).mockReturnValue(async () => Response.json(topology));
  syncCoordinationAdmissions([paired]);
  await readCoordination('studio', new AbortController().signal);
}

afterEach(() => syncCoordinationAdmissions([]));

describe('offline reporting', () => {
  it('keeps only display topology for a still-admitted paired identity', async () => {
    await confirmTopology();
    syncCoordinationAdmissions([offline]);
    const cached = offlineCoordination(offline);
    expect(cached?.workspaces[1]?.reporting).toEqual(topology.workspaces[1]?.reporting);
    expect(cached?.reviews).toEqual([]);
    expect(cached?.workspaces[0]?.declarationError).toBeUndefined();
    expect(offlineCoordination({ ...offline, via: 'cloud' })).toBeUndefined();
    expect(offlineCoordination({ ...offline, admissionLost: true })).toBeUndefined();
  });

  it('clears across identity change, including switching back to a previously cached identity', async () => {
    await confirmTopology();
    if (!('trustedDeviceId' in paired.host)) throw new Error('Expected a paired host in the fixture');
    syncCoordinationAdmissions([{ ...offline, host: { ...paired.host, trustedDeviceId: 'different-phone' } }]);
    syncCoordinationAdmissions([offline]);
    expect(offlineCoordination(offline)).toBeUndefined();
  });

  it('purges a denied read and does not restore it from a late response', async () => {
    await confirmTopology();
    let answer: (response: Response) => void = () => undefined;
    const late = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    vi.mocked(apiTransportForHost)
      .mockReturnValueOnce(() => late)
      .mockReturnValueOnce(async () => new Response(null, { status: 403 }));
    const pending = readCoordination('studio', new AbortController().signal);
    await expect(readCoordination('studio', new AbortController().signal)).resolves.toEqual({ coverage: 'denied' });
    answer(Response.json(topology));
    await expect(pending).resolves.toEqual({ coverage: 'denied' });
    syncCoordinationAdmissions([offline]);
    expect(offlineCoordination(offline)).toBeUndefined();
  });

  it('drops cached permissions when the sealed gateway refuses a device during an outage', async () => {
    await confirmTopology();
    let refuse: (reason: Error) => void = () => undefined;
    vi.mocked(apiTransportForHost).mockReturnValueOnce(
      () =>
        new Promise((_, reject) => {
          refuse = reject;
        }),
    );
    const pending = readCoordination('studio', new AbortController().signal);
    syncCoordinationAdmissions([offline]);
    refuse(Object.assign(new Error('Sealed HTTP failed (401).'), { status: 401 }));
    await expect(pending).resolves.toEqual({ coverage: 'denied' });
    expect(offlineCoordination(offline)).toBeUndefined();
  });

  it('drops a late read when admission is lost', async () => {
    await confirmTopology();
    let answer: (response: Response) => void = () => undefined;
    vi.mocked(apiTransportForHost).mockReturnValueOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const pending = readCoordination('studio', new AbortController().signal);
    syncCoordinationAdmissions([{ ...offline, admissionLost: true }]);
    answer(Response.json(topology));
    await expect(pending).resolves.toEqual({ coverage: 'denied' });
    expect(offlineCoordination(offline)).toBeUndefined();
  });
});

describe('reviewed coordinator role', () => {
  it('posts only the reviewed role and incumbent, without a fallback after conflict', async () => {
    await confirmTopology();
    const send = vi.fn(async () => new Response(null, { status: 409 }));
    vi.mocked(apiTransportForHost).mockReturnValueOnce(send);
    const signal = new AbortController().signal;
    expect((await writeReviewedRole('studio', 'platform', 'rowan', false, ['rowan'], signal)).status).toBe(409);
    expect(apiTransportForHost).toHaveBeenLastCalledWith('studio', { pairedOnly: true });
    expect(send).toHaveBeenCalledExactlyOnceWith('/api/workspaces/platform/sessions/rowan/role', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"coordinator":false,"expectedCoordinatorSessionIds":["rowan"]}',
      signal,
    });
    syncCoordinationAdmissions([offline]);
    await expect(writeReviewedRole('studio', 'platform', 'rowan', false, ['rowan'], signal)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('shows the dormant seat impact and freezes its exact local incumbent', () => {
    const preview = seatImpact(topology, 'platform', 'rowan', false, true);
    expect(preview).toMatchObject({
      dormant: true,
      expectedCoordinatorSessionIds: ['rowan'],
      downstream: [{ id: 'build' }],
    });
    expect(seatImpact(topology, 'platform', 'replacement', false, true)).toBeUndefined();
    expect(seatImpact(topology, 'platform', 'replacement', true, false)?.expectedCoordinatorSessionIds).toEqual([
      'rowan',
    ]);
  });
});
