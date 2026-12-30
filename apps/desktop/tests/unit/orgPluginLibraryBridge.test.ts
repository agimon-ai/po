import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import type { CloudAccount } from '@agimon-ai/po-identity/desktopAccount';
import { describe, expect, it, vi } from 'vitest';

import { attachOrgPluginLibraryBridge } from '../../src/adapters/orgPluginLibraryBridge';

const release = {
  org: 'a',
  name: '@private/test',
  version: '1.0.0',
  sha256: 'a'.repeat(64),
  integrity: 'sha512-pin',
  size: 3,
  kind: 'agent',
  removed: false,
};
function fixture() {
  const child = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() });
  const account = {
    status: vi.fn(async () => ({ signedIn: true, subject: 'user', issuer: 'https://cloud.example', org: 'a' })),
    listOrgPlugins: vi.fn(async () => ({ origin: 'https://cloud.example', org: 'a', releases: [release] })),
    downloadOrgPlugin: vi.fn(async () => new Uint8Array([1, 2, 3])),
  };
  attachOrgPluginLibraryBridge(child as unknown as ChildProcess, () => account as unknown as CloudAccount);
  const request = async (action: string, pin?: unknown) => {
    child.send.mockClear();
    child.emit('message', { type: 'po:org-library:request', version: 1, requestId: 'test', action, pin });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalled());
    return child.send.mock.calls[0]?.[0] as Record<string, unknown>;
  };
  return { child, account, request };
}
describe('inherited desktop library bridge', () => {
  it('returns status/list and exact verified archive, never account credentials', async () => {
    const { request, account } = fixture();
    expect((await request('status')).value).toEqual({
      signedIn: true,
      subject: 'user',
      issuer: 'https://cloud.example',
      org: 'a',
    });
    expect((await request('list')).ok).toBe(true);
    expect((await request('download', { ...release, issuer: 'https://cloud.example' })).value).toBe('AQID');
    expect(account.downloadOrgPlugin).toHaveBeenCalledWith('https://cloud.example', release);
  });
  it('independently resolves the pin and rejects foreign authority, removed and arbitrary paths', async () => {
    const { request, account } = fixture();
    for (const pin of [
      { path: '/tmp/plugin.tgz' },
      { ...release, issuer: 'https://cloud.example', personalOwner: 'user' },
      { ...release, issuer: 'https://foreign.example' },
      { ...release, issuer: 'https://cloud.example', sha256: 'b'.repeat(64) },
    ])
      expect((await request('download', pin)).ok).toBe(false);
    account.listOrgPlugins.mockResolvedValueOnce({
      origin: 'https://cloud.example',
      org: 'a',
      releases: [{ ...release, removed: true }],
    });
    expect((await request('download', { ...release, issuer: 'https://cloud.example' })).ok).toBe(false);
    expect(account.downloadOrgPlugin).not.toHaveBeenCalled();
  });
  it('preserves definitive auth failure versus network failure for child sync', async () => {
    const { request, account } = fixture();
    account.listOrgPlugins.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }));
    expect(await request('list')).toMatchObject({ ok: false, status: 403, offline: false });
    account.listOrgPlugins.mockRejectedValueOnce(new TypeError('network unavailable'));
    expect(await request('list')).toMatchObject({ ok: false, offline: true });
  });
});
