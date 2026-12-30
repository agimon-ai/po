import { describe, expect, it, vi } from 'vitest';

import {
  discoverMachineReadiness,
  type MachineCandidate,
  type MachineRuntime,
} from '../../../src/services/machineReadiness/index.js';

const definition = { source: 'workspace', key: 'review', revision: 'v2' };
const request = {
  kind: 'workflow',
  definition,
  workspaceId: 'w',
  packageName: 'review',
  capabilities: ['run'],
  bindings: ['shell', 'attached-computer'],
} as const;
const live: MachineRuntime = {
  generation: 1,
  workspaceId: 'w',
  workspaceEligible: true,
  providerConsentSatisfied: true,
  policyAllows: true,
  mounted: ['workflow'],
  definition,
  packages: new Map([['review', new Set(['run'])]]),
  bindings: request.bindings,
  capacity: true,
};
function candidate(hostId: string, runtime: Partial<MachineRuntime> = {}): MachineCandidate {
  return {
    target: { networkId: 'n', hostId, workspaceId: 'w' },
    generation: 1,
    visibleUntil: () => 30_000,
    probe: async () => ({ ...live, ...runtime }),
  };
}
const discover = (...hosts: MachineCandidate[]) => discoverMachineReadiness(hosts, request, () => 100);

describe('machine readiness', () => {
  it('does not shadow remote packages and returns only bounded, scoped live evidence', async () => {
    const local = candidate('local');
    const remote = candidate('remote', { capacity: false });
    Object.assign(remote.target, { endpoint: 'secret' });
    const offline = candidate('offline');
    offline.probe = async () => {
      throw new Error('secret');
    };
    const result = await discover(local, offline, remote);
    expect(result).toMatchObject([
      {
        target: { hostId: 'local' },
        generation: 1,
        state: 'ready',
        capabilities: request.bindings,
        observedAt: 100,
        expiresAt: 15100,
      },
      { target: { hostId: 'offline' }, state: 'unavailable', capabilities: [] },
      { target: { hostId: 'remote' }, state: 'busy' },
    ]);
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it('requires mounted runtime, exact definition, package capabilities and both requested bindings', async () => {
    const results = await discover(
      candidate('a', { mounted: [] }),
      candidate('b', { definition: { ...definition, revision: 'v1' } }),
      candidate('c', { packages: new Map([['review', new Set()]]) }),
      candidate('d', { bindings: ['attached-computer'] }),
      candidate('e', { bindings: ['shell'] }),
    );
    expect(results.map((r) => r.state)).toEqual(Array(5).fill('incompatible'));
    expect(results.map((r) => r.reasons)).toEqual([['runtime'], ['definition'], ['package'], ['binding'], ['binding']]);
  });
  it('fails closed on workspace, generation, policy or consent mismatch', async () => {
    const results = await discover(
      candidate('a', { workspaceEligible: false }),
      candidate('b', { workspaceId: 'other' }),
      candidate('c', { generation: 2 }),
      candidate('d', { policyAllows: false }),
      candidate('e', { providerConsentSatisfied: false }),
    );
    expect(results.map((r) => r.state)).toEqual(Array(5).fill('unavailable'));
  });
  it('excludes private hosts before probing and limiting; rechecks visibility before returning', async () => {
    const probe = vi.fn(async () => live);
    const hidden = { ...candidate('private'), visibleUntil: () => undefined, probe };
    const revoked = {
      ...candidate('revoked'),
      visibleUntil: vi.fn().mockReturnValueOnce(500).mockReturnValue(undefined),
    };
    const failed = {
      ...hidden,
      visibleUntil: () => {
        throw new Error('private');
      },
    };
    expect(await discover(hidden, revoked, failed)).toEqual([]);
    const visible = Array.from({ length: 33 }, (_, i) => candidate(String(i)));
    expect(await discover(...Array(40).fill(hidden), ...visible)).toHaveLength(32);
    expect(probe).not.toHaveBeenCalled();
    expect(
      await discoverMachineReadiness(visible, request, vi.fn().mockReturnValueOnce(100).mockReturnValue(15100)),
    ).toEqual([]);
  });
});
