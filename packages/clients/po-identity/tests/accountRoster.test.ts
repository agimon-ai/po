import { describe, expect, it, vi } from 'vitest';

import { removeAccountHub } from '../src/services/accountRoster';
import type { AccountRecord } from '../src/services/accountTrust';

const record: AccountRecord = {
  issuer: 'https://identity.example.com',
  subject: 'owner',
  alias: 'key',
  deviceId: 'phone',
  publicKey: 'phone-key',
  assurance: 'software',
};
function setup() {
  return {
    keys: { generateKey: vi.fn(), getPublicKey: vi.fn(), deleteKey: vi.fn(), sign: vi.fn(async () => 'signed') },
    get: vi.fn(async () => ({
      payload: {
        epoch: 4,
        hosts: [
          {
            payload: {
              hostId: 'mac',
              publicKey: 'mac-key',
              enrollmentGeneration: 2,
            },
          },
        ],
      },
    })),
    post: vi.fn(async (_path: string, _body: object): Promise<unknown> => ({
      tag: 'po/hub-removal-receipt/v1',
      payload: { removal: _body, voterChange: 'pending-quorum' },
    })),
    purge: vi.fn(async () => {}),
    now: () => 1000,
  };
}
const host = { hostId: 'mac', publicKey: 'mac-key', enrollmentGeneration: 2, networkIds: ['network'] };
describe('account computer removal', () => {
  it('does not purge local trust on issuer refusal', async () => {
    const ports = setup();
    ports.post.mockRejectedValue(new Error('issuer refused'));
    await expect(removeAccountHub(ports, record, host)).rejects.toThrow('issuer refused');
    expect(ports.purge).not.toHaveBeenCalled();
  });
  it('does not purge for a receipt bound to a different removal', async () => {
    const ports = setup();
    ports.post.mockResolvedValue({
      tag: 'po/hub-removal-receipt/v1',
      payload: { removal: {}, voterChange: 'not-required' },
    });
    await expect(removeAccountHub(ports, record, host)).rejects.toThrow('did not confirm removal');
    expect(ports.purge).not.toHaveBeenCalled();
  });
  it('refuses an enrollment changed since review', async () => {
    const ports = setup();
    await expect(removeAccountHub(ports, record, { ...host, enrollmentGeneration: 1 })).rejects.toThrow(
      'enrollment changed',
    );
    expect(ports.post).not.toHaveBeenCalled();
    expect(ports.purge).not.toHaveBeenCalled();
  });
  it('removes an offline computer through the issuer with exact-next-epoch eviction', async () => {
    const ports = setup();
    expect(await removeAccountHub(ports, record, host)).toBe('pending-quorum');
    expect(ports.get).toHaveBeenCalledExactlyOnceWith('/api/networks/network/roster');
    expect(ports.post).toHaveBeenCalledWith(
      '/api/networks/remove-hub',
      expect.objectContaining({
        tag: 'po/hub-removal/v1',
        payload: expect.objectContaining({
          hostId: 'mac',
          enrollmentGeneration: 2,
          changes: [
            expect.objectContaining({ payload: expect.objectContaining({ epoch: 5, change: { kind: 'evict' } }) }),
          ],
        }),
      }),
    );
    expect(ports.purge).toHaveBeenCalledOnce();
  });
});

describe('account roster consumer', () => {
  it('discovers all account networks containing the computer', async () => {
    const { readAccountRosters, discoverAccountComputer } = await import('../src/services/accountRoster');
    const get = vi.fn(async (path: string) =>
      path === '/organization/list'
        ? [{ id: 'a' }, { id: 'b' }]
        : {
            payload: {
              networkId: path.split('/')[3],
              hosts: [{ payload: { hostId: 'mac', publicKey: 'key', owner: record } }],
              changes: [],
            },
          },
    );
    expect(discoverAccountComputer(await readAccountRosters(get), 'mac', record).networkIds).toEqual(['a', 'b']);
  });
  it('purges an eviction on another phone, but never treats mere absence as removal', async () => {
    const { consumeAccountEvictions } = await import('../src/services/accountRoster');
    const purge = vi.fn(async () => {});
    const hosts = [
      { id: 'local', federationHostId: 'mac', enrollmentGeneration: 1 },
      { id: 'other', federationHostId: 'other' },
    ];
    await consumeAccountEvictions([{ networkId: 'a', payload: { hosts: [], changes: [] } }], hosts, purge);
    expect(purge).not.toHaveBeenCalled();
    await consumeAccountEvictions(
      [
        {
          networkId: 'a',
          payload: { hosts: [], changes: [{ payload: { hostId: 'mac', change: { kind: 'evict' } } }] },
        },
      ],
      hosts,
      purge,
    );
    expect(purge).toHaveBeenCalledExactlyOnceWith('local');
  });
  it('does not purge a fresh enrollment still present in a roster', async () => {
    const { consumeAccountEvictions } = await import('../src/services/accountRoster');
    const purge = vi.fn(async () => {});
    await consumeAccountEvictions(
      [
        {
          networkId: 'a',
          payload: {
            hosts: [{ payload: { hostId: 'mac' } }],
            changes: [{ payload: { hostId: 'mac', change: { kind: 'evict' } } }],
          },
        },
      ],
      [{ id: 'local', federationHostId: 'mac', enrollmentGeneration: 1 }],
      purge,
    );
    expect(purge).not.toHaveBeenCalled();
  });
});

it('keeps generation 2 pairing after generation 1 eviction', async () => {
  const { consumeAccountEvictions } = await import('../src/services/accountRoster');
  const purge = vi.fn(async () => {});
  await consumeAccountEvictions(
    [
      {
        networkId: 'a',
        payload: {
          hosts: [],
          changes: [{ payload: { hostId: 'mac', enrollmentGeneration: 1, change: { kind: 'evict' } } }],
        },
      },
    ],
    [{ id: 'local', federationHostId: 'mac', enrollmentGeneration: 2 }],
    purge,
  );
  expect(purge).not.toHaveBeenCalled();
});

describe('member host discovery and sharing', () => {
  const visible = {
    networkId: 'team',
    hostId: 'mac',
    publicKey: 'mac-key',
    label: 'mac',
    visibility: 'member' as const,
    canShare: true,
  };
  it('matches both host id and the locally pinned key, never discovery endpoints', async () => {
    const { pairedAccountHost } = await import('../src/services/accountRoster');
    const paired = { id: 'local', federationHostId: 'mac', signer: { publicKey: 'mac-key' } };
    expect(pairedAccountHost(visible, [paired])).toBe('local');
    expect(pairedAccountHost({ ...visible, publicKey: 'replacement' }, [paired])).toBeUndefined();
    expect(pairedAccountHost({ ...visible, hostId: 'other' }, [paired])).toBeUndefined();
  });
  it.each(['owner', 'admin', 'member'])(
    'reads visible hosts and derives %s permission from membership',
    async (role) => {
      const { readVisibleAccountHosts } = await import('../src/services/accountRoster');
      const get = vi.fn(async (path: string) =>
        path === '/organization/list'
          ? [{ id: 'team' }]
          : path.includes('get-full-organization')
            ? { members: [{ userId: record.subject, role }] }
            : {
                networkId: 'team',
                hosts: [
                  {
                    entry: { payload: { networkId: 'team', hostId: 'mac', publicKey: 'mac-key' } },
                    visibility: 'member',
                  },
                ],
              },
      );
      expect(await readVisibleAccountHosts(get, record.subject)).toEqual([{ ...visible, canShare: role !== 'member' }]);
      expect(get).toHaveBeenCalledWith('/api/networks/team/hosts/visible');
    },
  );
  it('registers newly claimed hosts as member-only', async () => {
    const { registerHostInRoster } = await import('../src/services/accountRoster');
    const ports = setup();
    ports.keys.getPublicKey.mockResolvedValue({ publicKey: record.publicKey, assurance: record.assurance });
    await registerHostInRoster(
      { ...ports, pinnedDevice: async () => record.publicKey },
      record,
      { hostId: 'mac', publicKey: 'mac-key', endpoints: ['https://mac.example'], voter: false },
      'team',
    );
    expect(ports.post).toHaveBeenCalledWith(
      '/api/networks/team/hosts',
      expect.objectContaining({ visibility: 'member' }),
    );
  });
  it('signs sharing changes with the hub-pinned account device and checks confirmation', async () => {
    const { setAccountHostVisibility } = await import('../src/services/accountRoster');
    const ports = setup();
    ports.keys.getPublicKey.mockResolvedValue({ publicKey: record.publicKey, assurance: record.assurance });
    const put = vi.fn(async () => ({ hostId: 'mac', visibility: 'org' }));
    const pairing = {
      federationHostId: 'mac',
      signer: { publicKey: 'mac-key' },
      person: record,
      accountDeviceKeyId: record.deviceId,
      enrollmentGeneration: 2,
    };
    const share = (host = visible, paired = pairing) =>
      setAccountHostVisibility({ ...ports, put, nonce: () => 'unique-nonce-12345' }, record, host, paired, 'org');
    await share();
    expect(put).toHaveBeenCalledWith('/api/networks/team/hosts/mac/visibility', {
      visibility: 'org',
      authorization: {
        tag: 'po/host-visibility/v1',
        signature: 'signed',
        payload: {
          issuer: record.issuer,
          subject: record.subject,
          networkId: 'team',
          hostId: 'mac',
          enrollmentGeneration: 2,
          deviceKeyId: record.deviceId,
          visibility: 'org',
          nonce: 'unique-nonce-12345',
          issuedAt: 1000,
          expiresAt: 61000,
        },
      },
    });
    put.mockClear();
    await expect(share({ ...visible, canShare: false })).rejects.toThrow('pinned');
    await expect(share(visible, { ...pairing, accountDeviceKeyId: 'other-phone' })).rejects.toThrow('pinned');
    await expect(share(visible, { ...pairing, signer: { publicKey: 'changed-key' } })).rejects.toThrow('pinned');
    expect(put).not.toHaveBeenCalled();
  });
});
