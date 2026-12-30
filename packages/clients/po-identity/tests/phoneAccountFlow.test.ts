import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ACCOUNT_BACK, SIGN_IN_UNREACHABLE } from '../src/constants/accountPages';
import {
  accountViewModel,
  createPhoneAccountFlow,
  recoveredComputers,
  type PhoneAccountFlow,
} from '../src/services/phoneAccountFlow';
import type { FlowCloudHost, FlowPairedHost } from '../src/services/phoneAccountFlow/type';

const record = {
  issuer: 'https://identity.example',
  subject: 'person',
  alias: 'key',
  publicKey: 'public',
  deviceId: 'phone',
  trust: 'approved' as const,
  assurance: 'hardware' as const,
};
type CloudHost = FlowCloudHost & { id: string };
const fake = {
  request: vi.fn(),
  hydrate: vi.fn(),
  proof: vi.fn(async () => ({})),
  remove: vi.fn(),
  selectIssuer: vi.fn(),
  providers: vi.fn(async (): Promise<{ providers: string[]; emailOtp: boolean; cloud?: boolean }> => ({
    providers: ['github'],
    emailOtp: true,
  })),
  personalOrg: vi.fn(async () => ({ organizationId: 'org-1', workspaceId: 'ws-1' })),
  ensureCloud: vi.fn(),
  setKey: vi.fn(async () => undefined),
  hosts: [] as FlowPairedHost[],
  cloudHosts: [] as CloudHost[],
};
const flows: PhoneAccountFlow[] = [];
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

function start(
  options: {
    firstRun?: boolean;
    t?: (key: string, fallback: string) => string;
    onScan?: () => void;
    onUseCloud?: (host: CloudHost) => Promise<unknown>;
    onForgetCloud?: (issuer: string) => Promise<unknown>;
  } = {},
) {
  const flow = createPhoneAccountFlow<CloudHost>(
    {
      account: {
        accountTrust: {
          hydrate: fake.hydrate,
          proof: fake.proof,
          forget: vi.fn(),
          prepareKey: vi.fn(),
          prepare: vi.fn(async () => undefined),
        } as never,
        createAccountClient: (async () => ({
          issuer: record.issuer,
          session: async () => ({ id: 'person' }),
          providers: fake.providers,
          request: fake.request,
          deleteAccount: fake.remove,
          personalOrg: fake.personalOrg,
          social: vi.fn(async () => undefined),
        })) as never,
        selectedIdentityIssuer: async () => record.issuer,
        selectIdentityIssuer: fake.selectIssuer,
        loadLocalAccount: async () => record,
      },
      deviceModel: 'iPhone',
      loadHosts: async () => fake.hosts,
      associateHostAccount: vi.fn(),
      hostRequest: vi.fn(),
      ensureCloudHost: fake.ensureCloud,
      loadCloudHosts: async () => fake.cloudHosts,
      setCloudProviderKey: fake.setKey,
      copy: vi.fn(),
      cameraAllowed: async () => true,
      onScan: options.onScan ?? vi.fn(),
      onUseCloud: options.onUseCloud,
      onForgetCloud: options.onForgetCloud,
      now: () => 1000,
    },
    { firstRun: options.firstRun, t: options.t },
  );
  flows.push(flow);
  flow.start();
  const view = () => accountViewModel(flow.state.state, { firstRun: !!options.firstRun });
  const act = async (action: string) => {
    await flow.run(action);
    await flush();
  };
  return { flow, view, act };
}

beforeEach(() => {
  vi.useFakeTimers();
  fake.hosts = [];
  fake.cloudHosts = [];
  fake.ensureCloud.mockReset();
  fake.setKey.mockClear();
  fake.request.mockReset();
  fake.remove.mockReset();
  fake.hydrate.mockResolvedValue(record);
  fake.request.mockResolvedValue({ hasEnrolled: true, devices: [], recoveryCodeCreatedAt: null });
});
afterEach(() => {
  for (const flow of flows.splice(0)) flow.dispose();
  vi.useRealTimers();
});

it('lists owned account computers, deduplicates networks and maps only federation identities to current local pins', async () => {
  const owned = (hostId: string, subject = 'person', issuer = record.issuer) => ({
    payload: { hostId, owner: { issuer, subject } },
  });
  const request = vi.fn(async (path: string) =>
    path === '/organization/list'
      ? [{ id: 'one' }, { id: 'two' }]
      : {
          payload: {
            hosts: [
              owned('remote'),
              owned('paired'),
              owned('old-pin'),
              owned('other', 'someone'),
              owned('foreign', 'person', 'https://elsewhere.example'),
            ],
          },
        },
  );
  const pairing = {
    id: 'local',
    origin: 'https://computer.example',
    label: 'My computer',
    person: { issuer: record.issuer, subject: 'person' },
    accountDeviceKeyId: 'phone',
    federationHostId: 'paired',
  };
  expect(
    await recoveredComputers(request, record, [
      pairing,
      { ...pairing, id: 'old', federationHostId: 'old-pin', accountDeviceKeyId: 'old-phone' },
    ]),
  ).toEqual([
    { id: 'remote', label: 'remote', linked: true, pinned: false },
    { id: 'local', label: 'My computer', linked: true, pinned: true },
    { id: 'old', label: 'My computer', linked: true, pinned: false },
  ]);
  expect(request).toHaveBeenCalledWith('/api/networks/one/roster');
  expect(request).toHaveBeenCalledWith('/api/networks/two/roster');
});

it('rejects malformed account network and roster responses', async () => {
  await expect(recoveredComputers(async () => ({}), record, [])).rejects.toThrow('invalid networks');
  const request = vi
    .fn()
    .mockResolvedValueOnce([{ id: 'network' }])
    .mockResolvedValueOnce({ payload: {} });
  await expect(recoveredComputers(request, record, [])).rejects.toThrow('invalid computer roster');
});

it('loads account-only computers after restoring recovered account trust', async () => {
  fake.hydrate.mockResolvedValue({ ...record, trust: 'recovered' });
  fake.request.mockImplementation(async (path: string) => {
    if (path === '/organization/list') return [{ id: 'personal' }];
    if (path === '/api/networks/personal/roster')
      return {
        payload: {
          hosts: [{ payload: { hostId: 'remote', owner: { issuer: record.issuer, subject: 'person' } } }],
        },
      };
    return { hasEnrolled: true, devices: [] };
  });
  const { view } = start();
  await flush();
  expect(view().locked).toBe(true);
  await flush();
  expect(view().hubs).toEqual([{ id: 'remote', label: 'remote', linked: true, pinned: false }]);
});

it('names your computers by the computer name, and by address only when a computer sent no name', async () => {
  const person = { issuer: record.issuer, subject: record.subject };
  fake.hosts = [
    { id: 'a', origin: 'https://localhost:7736', label: 'phone', displayName: 'Studio Mac', person },
    { id: 'b', origin: 'https://localhost:7739', label: 'phone' },
  ];
  const { view } = start();
  await flush();
  expect(view().hubs).toEqual([
    { id: 'a', label: 'Studio Mac', linked: true },
    { id: 'b', label: 'localhost:7739', linked: false },
  ]);
});

it('discovers only configured providers on the welcome surface', async () => {
  const { view } = start();
  await flush();
  expect(view().providers).toEqual(['github']);
});

it('says plainly when the sign-in server cannot be reached and keeps pairing available', async () => {
  fake.providers.mockRejectedValueOnce(
    new Error('fetch failed: A server with the specified hostname could not be found.'),
  );
  const onScan = vi.fn();
  const { flow, view, act } = start({ firstRun: true, onScan });
  await flush();
  expect(view()).toMatchObject({ page: 'welcome', firstRun: true, signInUnavailable: true, providers: [] });
  expect(view().error).toBe(SIGN_IN_UNREACHABLE);
  expect(accountViewModel({ ...flow.state.state, error: '无法连接登录服务器。' }, { firstRun: true })).toMatchObject({
    signInUnavailable: true,
    error: '无法连接登录服务器。',
  });
  expect(accountViewModel({ ...flow.state.state, errorCode: undefined }, { firstRun: true }).signInUnavailable).toBe(
    false,
  );
  await act('scan');
  expect(onScan).toHaveBeenCalledOnce();
  expect(view()).toMatchObject({ busy: false, signInUnavailable: false, error: undefined });
});

it('shows the server creation date for a just-saved recovery code', async () => {
  const { view, act } = start();
  await flush();
  fake.request.mockResolvedValue({ hasEnrolled: true, devices: [], recoveryCodeCreatedAt: 1_792_857_288_708 });
  await act('saved-code');
  expect(fake.request).toHaveBeenLastCalledWith('/devices');
  expect(view().recoveryCodeCreatedAt).toBe(1_792_857_288_708);
});

it('leads every account sub-page back to its parent through actions the flow handles', async () => {
  const parent: Record<string, string> = {
    welcome: 'welcome',
    account: 'account',
    'Email code': 'email',
    return: 'account',
  };
  const { view, act } = start();
  await flush();
  // How each page is entered; the code page needs a sent email, so it starts from its Back target.
  const enter: Record<string, string> = {
    methods: 'methods',
    email: 'Email code',
    'email-code': 'Email code',
    approve: 'approve-page',
    devices: 'devices',
    delete: 'delete-page',
    'recovery-chooser': 'recovery-chooser',
    recovery: 'recovery',
  };
  for (const [page, back] of Object.entries(ACCOUNT_BACK) as [string, string][]) {
    await act(enter[page]!);
    if (page !== 'email-code') expect(view().page).toBe(page);
    await act(back);
    expect([page, view().page]).toEqual([page, parent[back]]);
  }
});

it('restores pending recovery after restart', async () => {
  fake.request.mockResolvedValue({
    hasEnrolled: true,
    devices: [],
    pendingRecovery: { recoveryId: 'recovery', deviceId: 'phone', dueAt: 2000, status: 'waiting' },
  });
  const { view } = start({ firstRun: true });
  await flush();
  expect(view().page).toBe('wait');
});

it('localizes the confirmation instruction without changing DELETE or translating provider errors', async () => {
  const { flow, act, view } = start({
    t: (key, fallback) => (key === 'identity.phone.typeDelete' ? '请输入 DELETE 以删除账户。' : fallback),
  });
  await flush();
  flow.setCode('DELET');
  await act('delete');
  expect(fake.remove).not.toHaveBeenCalled();
  expect(view().error).toBe('请输入 DELETE 以删除账户。');
  fake.remove.mockRejectedValueOnce(new Error('provider: delete refused'));
  flow.setCode('DELETE');
  await act('delete');
  expect(fake.remove).toHaveBeenCalledOnce();
  expect(view().error).toBe('provider: delete refused');
  await act('delete');
  expect(view().notice).toContain('within 30 days');
});

it('cancels waiting recovery before requesting trusted-device approval', async () => {
  fake.request.mockResolvedValueOnce({
    hasEnrolled: true,
    devices: [],
    pendingRecovery: { recoveryId: 'recovery', deviceId: 'phone', dueAt: 2000, status: 'waiting' },
  });
  const { view, act } = start();
  await flush();
  fake.request.mockResolvedValue({ code: 'approval', expiresAt: 5000 });
  await act('found-device');
  expect(fake.request.mock.calls.map((call) => call[0])).toEqual([
    '/devices',
    '/devices/recovery/cancel',
    '/devices/approval/request',
  ]);
  expect(view().page).toBe('later-device');
});

it('polls approval and stops at expiry without waiting in real time', async () => {
  const { view, act } = start();
  await flush();
  fake.request.mockResolvedValue({ code: 'approval', expiresAt: 999 });
  await act('found-device');
  await vi.advanceTimersByTimeAsync(3000);
  await flush();
  expect(view().error).toContain('expired');
  const count = fake.request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(6000);
  expect(fake.request.mock.calls.length).toBe(count);
});

it('polls a live approval request until it is rejected, and only while in the foreground', async () => {
  const { flow, view, act } = start();
  await flush();
  fake.request.mockResolvedValueOnce({ code: 'approval', expiresAt: 5000 });
  await act('found-device');
  fake.request.mockResolvedValueOnce({ status: 'pending', expiresAt: 5000 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(fake.request).toHaveBeenLastCalledWith('/devices/approval?code=approval');
  expect(view().notice).toContain('Still waiting');
  flow.setForeground(false);
  await flush();
  const background = fake.request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(6000);
  expect(fake.request.mock.calls.length).toBe(background);
  flow.setForeground(true);
  await flush();
  fake.request.mockResolvedValueOnce({ status: 'rejected', expiresAt: 5000 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(view().error).toContain('declined');
  const count = fake.request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(3000);
  expect(fake.request.mock.calls.length).toBe(count);
});

it('leaves first-run welcome for sign-in on "Sign in for Po Cloud" and comes back', async () => {
  fake.hydrate.mockResolvedValue(undefined);
  const { view, act } = start({ firstRun: true });
  await flush();
  expect(view()).toMatchObject({ page: 'welcome', firstRun: true, welcomeBack: false });
  await act('cloud-sign-in');
  expect(view()).toMatchObject({ page: 'welcome', firstRun: false, welcomeBack: true });
  await act('welcome-back');
  expect(view()).toMatchObject({ page: 'welcome', firstRun: true, welcomeBack: false });
});

it('creates the Po Cloud host for the personal org, connects it, then saves and removes the provider key', async () => {
  const host = { id: 'cloud', person: { issuer: record.issuer, subject: 'person' } };
  fake.ensureCloud.mockResolvedValue(host);
  const onUseCloud = vi.fn(async () => undefined);
  const { flow, view, act } = start({ onUseCloud });
  await flush();
  expect(view().cloud).toEqual({ connected: false, label: undefined });
  await act('use-cloud');
  expect(fake.ensureCloud).toHaveBeenCalledWith({
    origin: record.issuer,
    person: { issuer: record.issuer, subject: 'person' },
    networkId: 'org-1',
    workspaceId: 'ws-1',
  });
  expect(onUseCloud).toHaveBeenCalledWith(host);
  expect(view().cloud).toEqual({ connected: true, label: undefined });
  await act('provider-key-save');
  expect(view().error).toBe('Paste a provider key first.');
  flow.setProviderKey('  sk-test  ');
  await act('provider-key-save');
  expect(fake.setKey).toHaveBeenLastCalledWith(host, 'sk-test');
  expect(view()).toMatchObject({ providerKey: '', notice: 'Provider key saved. New Po Cloud sessions use it.' });
  await act('provider-key-remove');
  expect(fake.setKey).toHaveBeenLastCalledWith(host, null);
});

it('finds the saved Po Cloud host for the signed-in person only', async () => {
  const saved = (subject: string, displayName: string) => ({
    id: subject,
    displayName,
    person: { issuer: record.issuer, subject },
  });
  fake.cloudHosts = [saved('someone', 'Theirs'), saved('person', 'Mine')];
  const { view } = start();
  await flush();
  await flush();
  expect(view().cloud).toEqual({ connected: true, label: 'Mine' });
});

it('connects Po Cloud on its own after "Sign in for Po Cloud" finishes, and only then', async () => {
  const host = { id: 'cloud', person: { issuer: record.issuer, subject: 'person' } };
  fake.ensureCloud.mockResolvedValue(host);
  const onUseCloud = vi.fn(async () => undefined);
  const signIn = async (viaCloud: boolean) => {
    fake.hydrate.mockResolvedValueOnce(undefined);
    const started = start({ firstRun: true, onUseCloud });
    await flush();
    expect(started.view().page).toBe('welcome');
    if (viaCloud) await started.act('cloud-sign-in');
    await started.act('GitHub');
    await flush();
    return started;
  };

  const plain = await signIn(false);
  expect(plain.view().page).toBe('account');
  expect(fake.ensureCloud).not.toHaveBeenCalled();
  expect(onUseCloud).not.toHaveBeenCalled();
  plain.flow.dispose();

  const viaCloud = await signIn(true);
  expect(fake.ensureCloud).toHaveBeenCalledExactlyOnceWith({
    origin: record.issuer,
    person: { issuer: record.issuer, subject: 'person' },
    networkId: 'org-1',
    workspaceId: 'ws-1',
  });
  expect(onUseCloud).toHaveBeenCalledExactlyOnceWith(host);
  expect(viaCloud.view()).toMatchObject({
    cloud: { connected: true },
    notice: 'Po Cloud is ready. Your personal workspace is in Sessions.',
  });
  await flush();
  expect(onUseCloud).toHaveBeenCalledTimes(1);
});

it('connects no Po Cloud, and offers none, on an identity home that runs none', async () => {
  fake.providers.mockResolvedValueOnce({ providers: ['github'], emailOtp: true, cloud: false });
  fake.hydrate.mockResolvedValueOnce(undefined);
  const started = start({ firstRun: true });
  await flush();
  await started.act('cloud-sign-in');
  await started.act('GitHub');
  await flush();
  expect(started.view()).toMatchObject({ page: 'account', cloudOffered: false });
  expect(fake.ensureCloud).not.toHaveBeenCalled();
});

it('forgets a Po Cloud host saved for an identity home that runs none, and refuses to make another', async () => {
  fake.providers.mockResolvedValueOnce({ providers: ['github'], emailOtp: true, cloud: false });
  fake.cloudHosts = [{ id: 'phantom', displayName: 'Phantom', person: { issuer: record.issuer, subject: 'person' } }];
  const onForgetCloud = vi.fn(async () => undefined);
  const { view, act } = start({ onForgetCloud });
  await flush();
  await flush();
  expect(onForgetCloud).toHaveBeenCalledExactlyOnceWith(record.issuer);
  expect(view().cloud).toEqual({ connected: false, label: undefined });
  await act('use-cloud');
  expect(view().error).toBe('This sign-in server runs no Po Cloud.');
  expect(fake.ensureCloud).not.toHaveBeenCalled();
});

it('stops patching state once disposed and starts cleanly again', async () => {
  const { flow, view } = start();
  flow.dispose();
  await flush();
  expect(view().providers).toEqual([]);
  flow.start();
  await flush();
  expect(view().providers).toEqual(['github']);
});

it('selects an identity home without asking it for sign-in methods, since it may be hosted Po Cloud', async () => {
  const { flow, act } = start();
  await flush();
  fake.providers.mockClear();
  flow.setIssuerDraft('https://po.example');
  await act('select-issuer');
  expect(fake.providers).not.toHaveBeenCalled();
  expect(flow.state.state.page).toBe('welcome');
});

it('rejects an empty sign-in server address without selecting an issuer', async () => {
  const { flow, act, view } = start({
    t: (key, fallback) => (key === 'identity.phone.enterServerAddress' ? 'Nhập địa chỉ máy chủ.' : fallback),
  });
  await flush();
  flow.setIssuerDraft('   ');
  await act('select-issuer');
  expect(view().error).toBe('Nhập địa chỉ máy chủ.');
  expect(fake.selectIssuer).not.toHaveBeenCalled();
});

it('returns across both recovery hops back to later-device without clearing approval polling', async () => {
  const { view, act } = start();
  await flush();
  fake.request.mockResolvedValueOnce({ code: 'approval-code', expiresAt: 10_000 });
  await act('found-device');
  expect(view().page).toBe('later-device');
  expect(view().approvalCode).toBe('approval-code');

  await act('recovery-chooser');
  expect(view().page).toBe('recovery-chooser');
  await act('recovery');
  expect(view().page).toBe('recovery');

  // First hop back: recovery -> recovery-chooser.
  await act('return');
  expect(view().page).toBe('recovery-chooser');
  // Second hop back: recovery-chooser -> later-device, with challenge intact.
  await act('return');
  expect(view().page).toBe('later-device');
  expect(view().approvalCode).toBe('approval-code');
  fake.request.mockResolvedValueOnce({ status: 'pending', expiresAt: 10_000 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(fake.request).toHaveBeenLastCalledWith('/devices/approval?code=approval-code');
});

it('never submits host QR secrets to the issuer and accepts a fresh approval scan', async () => {
  const { flow, act, view } = start();
  await flush();
  await act('approve-page');
  await act('scan-approval');
  fake.request.mockClear();
  flow.scanned('https://host.example/pair#code=secret&cc=1');
  expect(view().error).toContain('pair a computer');
  expect(flow.state.state.code).toBe('');
  expect(fake.request).not.toHaveBeenCalled();
  await act('scan-approval');
  flow.scanned('abcde-ghi_jk1234');
  expect(flow.state.state.code).toBe('abcde-ghi_jk1234');
  expect(view().error).toBeUndefined();
});
