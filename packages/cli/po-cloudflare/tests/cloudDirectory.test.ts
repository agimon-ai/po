import { createHash } from 'node:crypto';

import { initialRosterState, type NetworkRosterState } from '@agimon-ai/po-mesh';
import { namedSessionGroupId, type PeerHashCrypto } from '@agimon-ai/po-network';
import { expect, it, vi } from 'vitest';

import { cloudDirectory } from '../src/composition/cloudDirectory';

const testHostCrypto: PeerHashCrypto = {
  sha256Sync: (data) => createHash('sha256').update(data).digest(),
};
function fixture() {
  const visible = new Set(['cloud', 'a', 'b', 'other']);
  const roster = {
    ...initialRosterState('n'),
    epoch: 1,
    hosts: ['cloud', 'a', 'b', 'other', 'hidden'].map((hostId) => ({
      hostId,
      networkId: 'n',
      publicKey: hostId,
      endpoints: [],
      voter: false,
      deviceKeyId: hostId,
      issuedAt: 0,
      expiresAt: 10000,
      owner: { issuer: 'issuer', subject: hostId === 'other' ? 'visitor' : 'owner' },
    })),
    hostTrust: {
      cloud: 'issuer-cloud',
      a: 'issuer-member',
      b: 'device-pinned',
      other: 'issuer-member',
      hidden: 'issuer-member',
    },
  } satisfies NetworkRosterState;
  const read = vi.fn(async (_hostId: string) => ({ sessions: [{ sessionId: 'same', name: 'Review' }] }));
  const coordinator = vi.fn(async (id: string) =>
    id === 'w' ? { sessionId: 'caller', name: 'Cloud', generation: '1' } : undefined,
  );
  const direct = vi.fn(async () => ({ sessions: [] }));
  const directory = cloudDirectory({
    hostId: 'cloud',
    hostCrypto: testHostCrypto,
    roster: () => roster,
    visible: async () => visible,
    coordinator,
    read: direct,
    relay: read,
  });
  return {
    directory,
    direct,
    visible,
    coordinator,
    read,
    roster,
    discover: () => directory.discover('w', 'caller', new AbortController().signal),
  };
}

it('intersects issuer visibility, same owner and host trust before reading; distinguishes duplicate names', async () => {
  const { discover, read, direct, directory } = fixture();
  expect(await directory.discover('w', 'guest', new AbortController().signal)).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(await discover()).toEqual(['a', 'b'].map((id) => ({ sessionId: 'mesh/n/' + id + '/w/same', name: 'Review' })));
  expect(read.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
  expect(direct).not.toHaveBeenCalled();
});

it('revalidates caller sharing, visibility and enrollment after a remote read', async () => {
  for (const change of ['share', 'hidden', 'rotation']) {
    const { discover, read, visible, coordinator, roster } = fixture();
    read.mockImplementationOnce(async () => {
      if (change === 'share') coordinator.mockResolvedValue(undefined);
      if (change === 'hidden') visible.delete('a');
      if (change === 'rotation') roster.epoch++;
      return { sessions: [{ sessionId: 'same', name: 'Review' }] };
    });
    expect(await discover()).toEqual([]);
  }
});

it('exposes only the unshared coordinator of the exact workspace and group', async () => {
  const { directory, coordinator } = fixture();
  const input = { kind: 'sessions', workspaceId: 'w', groupIds: [namedSessionGroupId('coordinators', testHostCrypto)] };
  expect(await directory.respond('a', input)).toEqual({ sessions: [{ sessionId: 'caller', name: 'Cloud' }] });
  for (const id of ['hidden', 'other', 'unknown', 'cloud'])
    expect(await directory.respond(id, input)).toEqual({ sessions: [] });
  for (const invalid of [
    { workspaceId: 'other' },
    { kind: 'machines' },
    { groupIds: [namedSessionGroupId('private', testHostCrypto)] },
    { groupIds: [...input.groupIds, null] },
  ])
    expect(await directory.respond('a', { ...input, ...invalid })).toEqual({ sessions: [] });
  coordinator.mockResolvedValue(undefined);
  expect(await directory.respond('a', input)).toEqual({ sessions: [] });
});
