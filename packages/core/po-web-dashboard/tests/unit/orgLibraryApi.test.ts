import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ fetch: vi.fn(), write: vi.fn() }));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: { fetch: transport.fetch },
  fetchWithStepUp: transport.write,
}));
vi.mock('@agimon-ai/po-core/web', () => ({
  t: (_key: string, fallback: string) => fallback,
  pluginApiUrl: (_scope: unknown, plugin: string, path: string) => `/api/plugins/${plugin}${path}`,
}));
import { changeOrgLibrary, readOrgLibrary, uploadOrgLibrary } from '../../src/web/lib/orgLibraryApi';

const pin = {
  org: 'org-a',
  name: '@test/plugin',
  version: '1.0.0',
  sha256: 'a'.repeat(64),
  integrity: 'sha512-YQ==',
  size: 42,
  kind: 'agent' as const,
  removed: false,
};
const cloud = {
  ...pin,
  uploader: 'member-1',
  enabled: false,
  cloud: { status: 'desktop-only' as const, reason: 'Cloud agent resources are disabled.' },
};
const desktop = { ...pin, issuer: 'https://po.test' };
const json = (value: unknown, status = 200) => Response.json(value, { status });
const session = (role: string | null = 'owner', org = 'org-a') => json({ session: { org, orgName: 'Team A', role } });
let fetcher: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.clearAllMocks();
  fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => vi.unstubAllGlobals());

it('loads cloud membership and exact private releases without adding metadata', async () => {
  fetcher.mockResolvedValueOnce(session()).mockResolvedValueOnce(json({ releases: [cloud] }));
  const result = await readOrgLibrary('cloud');
  expect(result).toEqual({ org: 'org-a', orgName: 'Team A', role: 'owner', releases: [cloud], offline: false });
  expect(result?.releases[0]).not.toHaveProperty('description');
  expect(fetcher.mock.calls[1]).toEqual([
    '/hosts/cloud/api/plugins/library/releases',
    expect.objectContaining({ credentials: 'same-origin', cache: 'no-store', headers: { 'x-po-org': 'org-a' } }),
  ]);
});
it('accepts isolated runtime admission metadata without treating a ready release as enabled', async () => {
  const runtime = {
    ...cloud,
    kind: 'runtime',
    cloud: { status: 'runtime-ready', reason: 'Isolated admission verified' },
  };
  fetcher.mockResolvedValueOnce(session()).mockResolvedValueOnce(json({ releases: [runtime] }));
  expect((await readOrgLibrary('cloud'))?.releases).toEqual([runtime]);
});
it('does not let a disabled historical pin hide the new organization library', async () => {
  const current = { ...desktop, org: 'org-b' };
  transport.fetch.mockResolvedValueOnce(
    json({
      releases: [current],
      pins: [{ pin: desktop, enabled: false }],
      offline: false,
    }),
  );
  expect(await readOrgLibrary('desktop')).toMatchObject({ org: 'org-b', releases: [{ ...current, enabled: false }] });
});
it('returns a distinct signed-out result instead of an empty library or a load error', async () => {
  transport.fetch.mockResolvedValueOnce(json({ releases: [], pins: [], offline: false, signedIn: false }));
  expect(await readOrgLibrary('desktop')).toBeNull();
});
it('keeps actual transport and invalid-response failures distinct from signed-out', async () => {
  transport.fetch.mockRejectedValueOnce(new Error('Offline'));
  await expect(readOrgLibrary('desktop')).rejects.toThrow('Offline');
  transport.fetch.mockResolvedValueOnce(json({ releases: [], pins: [], offline: false, signedIn: true }));
  expect(await readOrgLibrary('desktop')).toMatchObject({ releases: [], offline: false });
  transport.fetch.mockResolvedValueOnce(json({ signedIn: true }));
  await expect(readOrgLibrary('desktop')).rejects.toThrow('invalid response');
});
it('names the Desktop team from the signed-in account only when its org matches', async () => {
  const status = vi.fn(async () => ({ org: 'org-a', team: 'Team A' }));
  vi.stubGlobal('poDesktop', { cloud: { status } });
  transport.fetch.mockImplementation(async () => json({ releases: [desktop], pins: [], offline: false }));
  expect((await readOrgLibrary('desktop'))?.orgName).toBe('Team A');
  status.mockResolvedValueOnce({ org: 'org-other', team: 'Other' });
  expect((await readOrgLibrary('desktop'))?.orgName).toBe('org-a');
});
it.each([null, '', 'guest'])('fails closed for unverified role %s', async (role) => {
  fetcher.mockResolvedValueOnce(session(role));
  await expect(readOrgLibrary('cloud')).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('rejects foreign org data instead of rendering another team', async () => {
  fetcher.mockResolvedValueOnce(session()).mockResolvedValueOnce(json({ releases: [{ ...cloud, org: 'foreign' }] }));
  await expect(readOrgLibrary('cloud')).rejects.toThrow();
});
it('refuses member writes and changed org before sending an activation', async () => {
  fetcher.mockResolvedValueOnce(session('member'));
  await expect(changeOrgLibrary('cloud', 'enable', cloud)).rejects.toThrow();
  fetcher.mockResolvedValueOnce(session('owner', 'foreign'));
  await expect(changeOrgLibrary('cloud', 'enable', cloud)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each(['enable', 'disable', 'remove', 'restore'] as const)(
  'sends exact cloud %s with same-origin CSRF',
  async (action) => {
    fetcher.mockResolvedValueOnce(session('admin,member')).mockResolvedValueOnce(json({ release: cloud }));
    await changeOrgLibrary('cloud', action, cloud);
    expect(fetcher.mock.calls[1]).toEqual([
      `/hosts/cloud/api/plugins/library/releases/%40test%2Fplugin/1.0.0/${pin.sha256}${action === 'remove' ? '' : `/${action}`}`,
      expect.objectContaining({
        method: action === 'remove' ? 'DELETE' : 'POST',
        credentials: 'same-origin',
        headers: { 'x-po-org': 'org-a', 'x-po-csrf': '1' },
      }),
    ]);
  },
);
it('uploads raw archive bytes, never auto enables, and preserves server errors', async () => {
  const file = new File(['archive'], 'plugin.zip');
  fetcher.mockResolvedValueOnce(session()).mockResolvedValueOnce(json({ release: cloud }));
  await uploadOrgLibrary('org-a', file, 'zip', 'agent');
  expect(fetcher.mock.calls[1]).toEqual([
    '/hosts/cloud/api/plugins/library/releases?format=zip&kind=agent',
    expect.objectContaining({ body: file, method: 'POST' }),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  fetcher.mockResolvedValueOnce(session()).mockResolvedValueOnce(json({ error: 'Archive integrity mismatch.' }, 422));
  await expect(uploadOrgLibrary('org-a', file, 'tgz', 'runtime')).rejects.toThrow('Archive integrity mismatch.');
});
it('My plugins uses only matching enabled local pins, not cloud state or other versions', async () => {
  transport.fetch.mockResolvedValueOnce(
    json({
      releases: [
        { ...desktop, enabled: true },
        { ...desktop, version: '2.0.0' },
      ],
      pins: [{ pin: desktop, enabled: true }],
      offline: false,
    }),
  );
  const result = await readOrgLibrary('desktop');
  expect(result?.role).toBe('member');
  expect(result?.releases.map((item) => item.enabled)).toEqual([true, false]);
  expect(fetcher).not.toHaveBeenCalled();
});
it('does not enable tombstones and rejects mixed local issuers', async () => {
  transport.fetch.mockResolvedValueOnce(
    json({ releases: [{ ...desktop, removed: true }], pins: [{ pin: desktop, enabled: true }], offline: true }),
  );
  expect((await readOrgLibrary('desktop'))?.releases[0]?.enabled).toBe(false);
  transport.fetch.mockResolvedValueOnce(
    json({ releases: [desktop, { ...desktop, issuer: 'https://other.test' }], pins: [], offline: false }),
  );
  await expect(readOrgLibrary('desktop')).rejects.toThrow();
});
it.each(['enable', 'disable'] as const)('writes accepted local %s pin over guarded host transport', async (action) => {
  transport.write.mockResolvedValueOnce(json({ pins: [] }));
  await changeOrgLibrary('desktop', action, desktop);
  expect(transport.write).toHaveBeenCalledWith(
    `/api/plugins/marketplace/org-library/${action}`,
    expect.objectContaining({
      body: JSON.stringify({
        issuer: desktop.issuer,
        org: pin.org,
        name: pin.name,
        version: pin.version,
        sha256: pin.sha256,
        integrity: pin.integrity,
      }),
    }),
  );
  expect(fetcher).not.toHaveBeenCalled();
});

const personal = { ...cloud, personalOwner: 'u' };
const member = () => json({ session: { org: pin.org, userId: 'u', role: 'member' } });
const privateBase = '/hosts/cloud/api/plugins/library/personal/releases';
it('loads only the current member’s private releases and never retries an upload to the organization', async () => {
  fetcher.mockResolvedValueOnce(member()).mockResolvedValueOnce(json({ releases: [personal] }));
  expect((await readOrgLibrary('cloud', 'personal'))?.releases).toEqual([personal]);
  expect(fetcher.mock.calls[1][0]).toBe(privateBase);
  fetcher.mockResolvedValueOnce(member()).mockResolvedValueOnce(json({ releases: [cloud] }));
  await expect(readOrgLibrary('cloud', 'personal')).rejects.toThrow();
  fetcher.mockResolvedValueOnce(member()).mockResolvedValueOnce(json({ error: 'Unavailable' }, 503));
  await expect(
    uploadOrgLibrary(pin.org, new File(['archive'], 'plugin.zip'), 'zip', 'agent', { scope: 'personal', owner: 'u' }),
  ).rejects.toThrow('Unavailable');
  expect(fetcher.mock.calls[5][0]).toBe(privateBase + '?format=zip&kind=agent');
  expect(fetcher).toHaveBeenCalledTimes(6);
});
it.each(['enable', 'disable', 'remove', 'restore'] as const)('routes private %s only for the owner', async (action) => {
  fetcher.mockResolvedValueOnce(member()).mockResolvedValueOnce(json({}));
  await changeOrgLibrary('cloud', action, personal);
  expect(fetcher.mock.calls[1][0]).toBe(
    privateBase + '/%40test%2Fplugin/1.0.0/' + pin.sha256 + (action === 'remove' ? '' : '/' + action),
  );
  fetcher.mockResolvedValueOnce(member());
  await expect(changeOrgLibrary('cloud', action, { ...personal, personalOwner: 'other' })).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it.each(['enable', 'disable'] as const)(
  'isolates identical private and shared pins during desktop %s',
  async (action) => {
    const local = { ...desktop, personalOwner: 'u' };
    transport.fetch.mockResolvedValueOnce(
      json({ releases: [desktop, local], pins: [{ pin: local, enabled: true }], offline: false }),
    );
    expect((await readOrgLibrary('desktop'))?.releases.map((item) => item.enabled)).toEqual([false, true]);
    transport.write.mockResolvedValueOnce(json({}));
    await changeOrgLibrary('desktop', action, local);
    expect(JSON.parse(transport.write.mock.calls[0][1].body)).toMatchObject({ personalOwner: 'u' });
    fetcher.mockResolvedValueOnce(member());
    await expect(changeOrgLibrary('cloud', action, { ...personal, kind: 'runtime' })).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);
