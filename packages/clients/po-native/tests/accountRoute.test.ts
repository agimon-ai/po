import type { ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  permission: { granted: true },
  requestPermission: vi.fn(),
  cursor: 0,
  values: [] as unknown[],
  effects: [] as Array<() => void | (() => void)>,
  discover: vi.fn(),
  loadCloudHosts: vi.fn(async (): Promise<object[]> => []),
  ensureCloudHost: vi.fn(async (input: object) => ({ id: 'cloud', ...input })),
  flowHost: undefined as Record<string, unknown> | undefined,
  hostedOptions: undefined as unknown,
  selfOptions: undefined as unknown,
  preventRemove: vi.fn(),
  flow: {
    state: { state: { page: 'account', email: '', scanning: false, foreground: true } },
    start: vi.fn(),
    dispose: vi.fn(),
    run: vi.fn(),
    scanned: vi.fn(),
    setForeground: vi.fn(),
    setDeviceName: vi.fn(),
    setIssuerDraft: vi.fn(),
    setEmail: vi.fn(),
    setCode: vi.fn(),
    setProviderKey: vi.fn(),
    setTeamName: vi.fn(),
  },
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = fake.cursor++;
    if (!(index in fake.values)) fake.values[index] = typeof initial === 'function' ? initial() : initial;
    return [
      fake.values[index],
      (next: unknown) => {
        fake.values[index] = typeof next === 'function' ? next(fake.values[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: (run: () => void | (() => void)) => void fake.effects.push(run),
}));
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('@agimon-ai/po-identity/phone', () => ({
  createPhoneAccountFlow: (host: Record<string, unknown>, options: unknown) => {
    fake.flowHost = host;
    fake.selfOptions = options;
    return fake.flow;
  },
  createHostedAccountFlow: (host: Record<string, unknown>, _bootstrap: unknown, options: unknown) => {
    fake.flowHost = host;
    fake.hostedOptions = options;
    return fake.flow;
  },
  accountViewModel: (state: { page: string }, options: object) => ({ page: state.page, ...options }),
  hostedAccountViewModel: (state: { page: string }) => ({ page: state.page, hosted: true, account: { team: 'Home' } }),
}));
vi.mock('@tanstack/react-store', () => ({ useStore: (store: { state?: unknown }) => store.state }));
vi.mock('@react-navigation/native', () => ({ usePreventRemove: fake.preventRemove }));
vi.mock('expo-constants', () => ({ default: { platform: { ios: { model: 'iPhone 17 Pro' } } } }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-camera', () => ({
  CameraView: 'camera',
  useCameraPermissions: () => [fake.permission, fake.requestPermission],
}));
vi.mock('react-native', () => ({
  View: 'view',
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock('../src/app/SharedAccessRoutes', () => ({ InvitationScreen: 'invitation' }));
vi.mock('../src/screens/SharedAccount', () => ({
  StartScreen: 'start',
  TeamScreen: 'team',
  InvitationScreen: 'invitation',
  InvitationEntry: 'entry',
}));
vi.mock('../src/screens/AccountScreen', () => ({
  AccountView: 'account-view',
  accountBack: (page: string) => ({ devices: 'account', email: 'welcome' })[page],
  accountTitle: (page: string) => `title:${page}`,
}));
vi.mock('../src/services/accountClient', () => ({
  accountGeneration: { state: 0 },
  accountLinkNotice: { state: undefined },
  accountTrust: {},
  createAccountClient: vi.fn(),
  hostedAccount: { discover: fake.discover },
  loadLocalAccount: vi.fn(),
  selectedIdentityIssuer: async () => 'https://cloud.example',
  selectIdentityIssuer: vi.fn(),
}));
vi.mock('../src/services/cloudHosts', () => ({
  loadCloudHosts: fake.loadCloudHosts,
  ensureCloudHost: fake.ensureCloudHost,
}));
vi.mock('../src/app/OnboardingRoute', () => ({
  WithOnboardingLanguage: ({ children }: { children: unknown }) => children,
}));
vi.mock('../src/app/cloudRuntime', () => ({ setCloudProviderKey: vi.fn() }));
vi.mock('../src/services/apiTransport', () => ({ apiTransportForHost: vi.fn() }));
vi.mock('../src/services/deviceTrust', () => ({ loadHosts: vi.fn(), associateHostAccount: vi.fn() }));

import { AccountRoute } from '../src/app/AccountRoute';

const bootstrap = {
  kind: 'hosted',
  issuer: 'https://cloud.example',
  authBasePath: '/api/auth',
  cloudApiPrefix: '/hosts/cloud',
  emailOtp: true,
  session: {
    userId: 'person',
    email: 'a@example.com',
    org: 'org-1',
    orgName: 'Home',
    needsOrg: null,
    orgs: [{ org: 'org-1', name: 'Home', role: 'owner' }],
  },
  workspace: { id: 'ws-1' },
};
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const props = { firstRun: true, onScan: vi.fn(), onUseCloud: vi.fn(async () => undefined), onForgetCloud: vi.fn() };
async function settle(): Promise<ReactElement<Record<string, unknown>>> {
  fake.cursor = 0;
  AccountRoute(props);
  for (const run of fake.effects.splice(0)) run();
  await flush();
  fake.cursor = 0;
  return AccountRoute(props) as ReactElement<Record<string, unknown>>;
}

beforeEach(() => {
  fake.values = [];
  fake.effects = [];
  fake.flowHost = undefined;
  vi.clearAllMocks();
});

it('asks the selected issuer first, then signs in to hosted Po Cloud with its own flow', async () => {
  fake.discover.mockResolvedValueOnce(bootstrap);
  fake.cursor = 0;
  expect((AccountRoute(props) as ReactElement<Record<string, unknown>>).props).toMatchObject({ busy: true });
  fake.effects = [];
  const route = await settle();
  expect(fake.discover).toHaveBeenCalledWith('https://cloud.example');
  expect(route.props).toMatchObject({ bootstrap });
  // Render the hosted route to bind its capabilities.
  fake.cursor = 0;
  fake.values = [];
  (route.type as (props: object) => unknown)(route.props);
  const host = fake.flowHost as {
    useSaved: (host: object) => Promise<unknown>;
    saved: (b: typeof bootstrap & { workspaces?: { id: string }[] }, selected: { id: string }) => Promise<unknown>;
    connect: (b: typeof bootstrap) => Promise<unknown>;
    forget: (issuer: string) => Promise<unknown>;
  };
  const a = bootstrap.workspace;
  const b = { id: 'ws-2' };
  const saved = {
    person: { issuer: bootstrap.issuer, subject: bootstrap.session.userId },
    networkId: bootstrap.session.org,
    workspaceId: a.id,
    hosted: { apiPrefix: bootstrap.cloudApiPrefix },
  };
  fake.loadCloudHosts.mockResolvedValue([saved]);
  expect(await host.saved(bootstrap, a)).toEqual(saved);
  expect(await host.saved({ ...bootstrap, workspaces: [a, b] }, b)).toBeUndefined();
  expect(await host.saved({ ...bootstrap, workspaces: [b] }, a)).toBeUndefined();
  fake.discover.mockResolvedValueOnce({ ...bootstrap, session: { ...bootstrap.session, orgs: [] } });
  await expect(host.useSaved(saved)).rejects.toThrow('Your team or workspace changed');
  fake.discover.mockResolvedValueOnce({ ...bootstrap, session: { ...bootstrap.session, userId: 'another' } });
  await expect(host.connect(bootstrap)).rejects.toThrow('Your team or workspace changed');
  expect(fake.ensureCloudHost).not.toHaveBeenCalled();
  expect(props.onUseCloud).not.toHaveBeenCalled();
  fake.discover.mockResolvedValueOnce(bootstrap).mockResolvedValueOnce(bootstrap);
  await host.useSaved(saved);
  expect(props.onUseCloud).toHaveBeenCalledWith(saved);
  props.onUseCloud.mockClear();
  await host.connect(bootstrap);
  expect(fake.ensureCloudHost).toHaveBeenCalledWith({
    origin: 'https://cloud.example',
    person: { issuer: 'https://cloud.example', subject: 'person' },
    networkId: 'org-1',
    workspaceId: 'ws-1',
    hosted: { apiPrefix: '/hosts/cloud' },
  });
  expect(props.onUseCloud).toHaveBeenCalledOnce();
  await host.forget('https://cloud.example');
  expect(props.onForgetCloud).toHaveBeenCalledWith('https://cloud.example');
  await expect(host.connect({ ...bootstrap, workspace: null as never })).rejects.toThrow('Choose a team');
});

it('keeps a self-hosted identity home on its own flow, never the hosted one', async () => {
  fake.discover.mockResolvedValueOnce(undefined);
  const route = await settle();
  expect(route.props).not.toHaveProperty('bootstrap');
  fake.cursor = 0;
  fake.values = [];
  (route.type as (props: object) => unknown)(route.props);
  expect(fake.flowHost).toMatchObject({ deviceModel: 'iPhone 17 Pro' });
  expect(fake.selfOptions).toEqual({
    firstRun: true,
    foreground: true,
    t: expect.any(Function),
    readLocale: expect.any(Function),
  });
  const { registerLocaleCatalog, setLocale } = await import('@agimon-ai/po-core/native');
  const unregister = registerLocaleCatalog('zh-CN', { 'test.account.live': '当前语言' });
  const options = fake.selfOptions as { t: (key: string, fallback: string) => string; readLocale: () => string };
  try {
    for (const [locale, expected] of [
      ['en', 'Current language'],
      ['zh-CN', '当前语言'],
      ['en', 'Current language'],
    ]) {
      setLocale(locale);
      expect(options.readLocale()).toBe(locale);
      expect(options.t('test.account.live', 'Current language')).toBe(expected);
    }
  } finally {
    setLocale('en');
    unregister();
  }
});

it('says plainly when sign-in cannot be reached, and still offers pairing', async () => {
  fake.discover.mockRejectedValueOnce(new Error('Po Cloud answered 503. Try again in a moment.'));
  const route = await settle();
  expect(route.props).toMatchObject({
    signInUnavailable: true,
  });
  expect(route.props.error).toBeUndefined();
  (route.props.onAction as (action: string) => void)('scan');
  expect(props.onScan).toHaveBeenCalledOnce();
});

it('offers computer pairing when Po Cloud discovery never finishes', async () => {
  vi.useFakeTimers();
  try {
    fake.discover.mockImplementationOnce(() => new Promise(() => undefined));
    fake.cursor = 0;
    AccountRoute(props);
    for (const run of fake.effects.splice(0)) run();
    await vi.advanceTimersByTimeAsync(10_000);
    fake.cursor = 0;
    const route = AccountRoute(props) as ReactElement<Record<string, unknown>>;
    expect(route.props).toMatchObject({
      busy: false,
      signInUnavailable: true,
    });
    expect(route.props.error).toBeUndefined();
    (route.props.onAction as (action: string) => void)('scan');
    expect(props.onScan).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('lets the person leave an unreachable sign-in server for another, without restoring it', async () => {
  fake.discover.mockRejectedValueOnce(new Error('Po cannot reach your sign-in server right now.'));
  const route = await settle();
  (route.props.onAction as (action: string) => void)('methods');
  fake.cursor = 0;
  const next = AccountRoute(props) as ReactElement<Record<string, unknown>>;
  expect(next.props).toMatchObject({ page: 'methods' });
  fake.cursor = 0;
  fake.values = [];
  (next.type as (props: object) => unknown)(next.props);
  expect(fake.selfOptions).toMatchObject({ page: 'methods', restore: false });
  expect(fake.discover).toHaveBeenCalledOnce();
});

it('in the Settings stack, gives the header the title and makes its Back step to the parent account page', async () => {
  fake.discover.mockResolvedValueOnce(undefined);
  fake.flow.state.state.page = 'devices';
  const stack = { setOptions: vi.fn() };
  fake.cursor = 0;
  AccountRoute({ ...props, stack });
  for (const run of fake.effects.splice(0)) run();
  await flush();
  fake.cursor = 0;
  const route = AccountRoute({ ...props, stack }) as ReactElement<Record<string, unknown>>;
  fake.cursor = 0;
  fake.values = [];
  const fragment = (route.type as (props: object) => ReactElement<{ children: ReactElement[] }>)(route.props);
  const page = fragment.props.children[0] as ReactElement<Record<string, unknown>>;
  const view = (page.type as (props: object) => ReactElement<Record<string, unknown>>)(page.props);
  for (const run of fake.effects.splice(0)) run();
  expect(view.props).toMatchObject({ page: 'devices', inStack: true });
  expect(stack.setOptions).toHaveBeenCalledWith({ title: 'title:devices', headerBackTitle: 'Back' });
  const [prevent, onPrevent] = fake.preventRemove.mock.lastCall as [boolean, () => void];
  expect(prevent).toBe(true);
  onPrevent();
  expect(fake.flow.run).toHaveBeenCalledWith('account');
  fake.flow.state.state.page = 'account';
});

it('lets header Back leave Account from the top of hosted sign-in, where stepping back has nowhere to go', async () => {
  fake.discover.mockResolvedValueOnce(bootstrap);
  fake.flow.state.state.page = 'email';
  const stack = { setOptions: vi.fn() };
  const settings = { ...props, firstRun: false, stack };
  fake.cursor = 0;
  AccountRoute(settings);
  for (const run of fake.effects.splice(0)) run();
  await flush();
  fake.cursor = 0;
  const route = AccountRoute(settings) as ReactElement<Record<string, unknown>>;
  fake.cursor = 0;
  fake.values = [];
  const page = (route.type as (props: object) => ReactElement<Record<string, unknown>>)(route.props);
  (page.type as (props: object) => unknown)(page.props);
  for (const run of fake.effects.splice(0)) run();
  expect(fake.preventRemove.mock.lastCall?.[0]).toBe(false);
  expect(stack.setOptions).toHaveBeenCalledWith({ title: 'title:email', headerBackTitle: 'Settings' });
  fake.flow.state.state.page = 'account';
});

it('restores hosted origin and email draft on Back from methods without rediscovery, while Retry rediscovers', async () => {
  fake.discover.mockResolvedValueOnce(bootstrap);
  const hosted = await settle();
  expect(fake.discover).toHaveBeenCalledOnce();

  // Render HostedAccountRoute with an email draft and tap Use a different sign-in server.
  fake.flow.state.state = { page: 'email', email: 'alex@example.com', scanning: false, foreground: true };
  const routeValues = fake.values;
  fake.values = [];
  fake.cursor = 0;
  (hosted.type as (p: object) => unknown)(hosted.props);
  // Restore AccountRoute's state array before invoking setMode via onOwnServer.
  fake.values = routeValues;
  (fake.flowHost as { onOwnServer: () => void }).onOwnServer();

  // AccountRoute is now in self-hosted methods mode; Back restores hosted mode with resume.
  fake.cursor = 0;
  const methodsRoute = AccountRoute(props) as ReactElement<Record<string, unknown>>;
  expect(methodsRoute.props).toMatchObject({ page: 'methods' });
  (methodsRoute.props.onBack as () => void)();
  fake.cursor = 0;
  const restored = AccountRoute(props) as ReactElement<Record<string, unknown>>;
  expect(restored.props).toMatchObject({
    bootstrap,
    resume: { page: 'email', email: 'alex@example.com' },
  });
  expect(fake.discover).toHaveBeenCalledOnce();

  // Mount restored HostedAccountRoute and confirm resume + t reach createHostedAccountFlow.
  fake.values = [];
  fake.cursor = 0;
  (restored.type as (p: object) => unknown)(restored.props);
  expect(fake.hostedOptions).toMatchObject({
    firstRun: true,
    resume: { page: 'email', email: 'alex@example.com' },
    t: expect.any(Function),
  });

  // Unreachable Retry calls discover once more.
  fake.values = [];
  fake.effects = [];
  fake.discover.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(bootstrap);
  const unreachable = await settle();
  fake.effects = [];
  expect(fake.discover).toHaveBeenCalledTimes(2);
  (unreachable.props.onAction as (action: string) => void)('retry');
  fake.cursor = 0;
  AccountRoute(props);
  for (const run of fake.effects.splice(0)) run();
  await flush();
  expect(fake.discover).toHaveBeenCalledTimes(3);
  fake.flow.state.state = { page: 'account', email: '', scanning: false, foreground: true };
});

it('dispatches scan directly without waiting on flow.run in hosted and self-hosted routes', async () => {
  // Hosted route
  fake.discover.mockResolvedValueOnce(bootstrap);
  const hosted = await settle();
  fake.values = [];
  fake.cursor = 0;
  const hostedTree = (hosted.type as (p: object) => ReactElement<{ children: ReactElement<Record<string, unknown>> }>)(
    hosted.props,
  );
  const hostedPage = hostedTree.props.children;
  (hostedPage.props.onAction as (action: string) => void)('scan');
  expect(props.onScan).toHaveBeenCalledOnce();
  expect(fake.flow.run).not.toHaveBeenCalled();

  // Self-hosted route
  props.onScan.mockClear();
  fake.values = [];
  fake.effects = [];
  fake.discover.mockResolvedValueOnce(undefined);
  const self = await settle();
  fake.values = [];
  fake.cursor = 0;
  const selfFragment = (
    self.type as (p: object) => ReactElement<{ children: ReactElement<Record<string, unknown>>[] }>
  )(self.props);
  const selfPage = selfFragment.props.children[0]!;
  (selfPage.props.onAction as (action: string) => void)('scan');
  expect(props.onScan).toHaveBeenCalledOnce();
  expect(fake.flow.run).not.toHaveBeenCalled();
});

it('retries camera permission on approval and forwards only the first scan', async () => {
  fake.discover.mockResolvedValueOnce(undefined);
  const route = await settle();
  fake.values = [];
  fake.flow.state.state.page = 'approve';
  fake.permission.granted = false;
  fake.requestPermission.mockResolvedValueOnce({ granted: false }).mockResolvedValueOnce({ granted: true });
  const render = () => {
    fake.cursor = 0;
    return (
      route.type as (props: object) => ReactElement<{
        children: ReactElement<{ children: ReactElement<{ onBarcodeScanned: (event: { data: string }) => void }> }>[];
      }>
    )(route.props);
  };
  try {
    render();
    const host = fake.flowHost as { cameraAllowed: () => Promise<boolean> };
    expect(await host.cameraAllowed()).toBe(false);
    expect(await host.cameraAllowed()).toBe(true);
    fake.permission.granted = true;
    fake.flow.state.state.scanning = true;
    const camera = render().props.children[1]!.props.children;
    camera.props.onBarcodeScanned({ data: 'abcde-ghi_jk1234' });
    camera.props.onBarcodeScanned({ data: 'abcde-ghi_jk1234' });
    expect(fake.flow.scanned).toHaveBeenCalledExactlyOnceWith('abcde-ghi_jk1234');
  } finally {
    fake.permission.granted = true;
    fake.flow.state.state.scanning = false;
    fake.flow.state.state.page = 'account';
  }
});
vi.mock('../src/screens/HostedOnboarding', () => ({ WorkspaceChoiceStep: 'workspace-choice' }));
it('shows workspace choices over the previous hosted page and forwards selection to the flow', async () => {
  fake.discover.mockResolvedValueOnce(bootstrap);
  const route = await settle();
  fake.cursor = 0;
  fake.values = [];
  const workspaceChoices = [{ id: 'one' }, { id: 'two' }];
  const original = fake.flow.state.state;
  fake.flow.state.state = Object.assign({}, original, { page: 'email-code', workspaceChoices });
  const wrapper = (route.type as (props: object) => ReactElement<{ children: ReactElement }>)(route.props);
  fake.flow.state.state = original;
  const page = wrapper.props.children;
  const choice = (page.type as (props: unknown) => ReactElement<{ onAction: (action: string) => void }>)(page.props);
  expect(choice.type).toBe('workspace-choice');
  expect(choice.props).toMatchObject({ team: 'Home', choices: workspaceChoices });
  choice.props.onAction('workspace:two');
  expect(fake.flow.run).toHaveBeenCalledExactlyOnceWith('workspace:two');
});

it('retains an invitation through email sign-in without restoring an unrelated workspace', async () => {
  fake.discover.mockResolvedValueOnce(bootstrap);
  const route = await settle();
  const original = fake.flow.state.state;
  const link = 'po://invitation?url=https%3A%2F%2Fcloud.example%2Fapi%2Fowner%2Finvitations%2Fabc';
  const render = () => {
    fake.cursor = 0;
    return (
      route.type as (props: object) => ReactElement<{ link: string; onDone: () => void; onSwitch: () => Promise<void> }>
    )({ ...route.props, sharedAccess: true, firstRun: false, invitation: link });
  };
  fake.values = [];
  try {
    fake.flow.state.state = Object.assign({}, original, { page: 'email', bootstrap: { ...bootstrap, session: null } });
    expect(render().type).not.toBe('invitation');
    fake.flow.state.state = Object.assign({}, original, { page: 'cloud', bootstrap });
    const screen = render();
    expect(screen.type).toBe('invitation');
    expect(screen.props.link).toBe(link);
    const host = fake.flowHost as { connect: (setup: object) => Promise<unknown> };
    expect(await host.connect(bootstrap)).toBeUndefined();
    expect(props.onUseCloud).not.toHaveBeenCalled();
    await screen.props.onSwitch();
    expect(fake.flow.run).toHaveBeenCalledWith('sign-out');
    screen.props.onDone();
    expect(fake.flow.run).toHaveBeenLastCalledWith('retry');
    expect(render().type).not.toBe('invitation');
  } finally {
    fake.flow.state.state = original;
  }
});
