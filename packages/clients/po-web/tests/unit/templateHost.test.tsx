// @vitest-environment jsdom
import type { InstalledWebTemplate, TemplateConfiguration } from '@agimon-ai/po-web-dashboard';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { CloudAccountStatus } from '../../src/types/cloud';
import { initShellContext, resetShellContext } from '../../src/web/lib/shellContext';

const dashboard = vi.hoisted(() => ({
  revision: 0,
  templates: [] as InstalledWebTemplate[],
  useTemplateConfiguration: vi.fn<(workspaceId?: string) => TemplateConfiguration>(),
  refreshTemplateConfiguration: vi.fn(async () => {}),
  saveTemplateDefault: vi.fn(async () => true),
  reloadWebTemplateDecision: vi.fn(async () => {}),
}));
vi.mock('@agimon-ai/po-web-dashboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-dashboard')>()),
  useWebPluginRegistry: () => dashboard.revision,
  webTemplateCatalog: () => ({ templates: dashboard.templates, diagnostics: [] }),
  hostWebTemplateCatalog: () => ({ templates: dashboard.templates, diagnostics: [] }),
  useTemplateConfiguration: dashboard.useTemplateConfiguration,
  refreshTemplateConfiguration: dashboard.refreshTemplateConfiguration,
  saveTemplateDefault: dashboard.saveTemplateDefault,
  reloadWebTemplateDecision: dashboard.reloadWebTemplateDecision,
}));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useRouterState: <T,>({ select }: { select: (state: { location: { pathname: string } }) => T }) =>
    select({ location: { pathname: '/' }, matches: [] } as Parameters<typeof select>[0]),
}));
vi.mock('../../src/web/lib/pluginRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/pluginRuntime')>()),
  focusWebPluginStyles: vi.fn(),
}));

import { defineWebPlugin, HOST_SLOTS } from '@agimon-ai/po-core/web';
import {
  installWebPlugins,
  resetWebPlugins,
  settingsSection,
  shellAccountBootstrapStore,
  sessionsStore,
  webPluginCompositionStore,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard';
import { SettingsSectionBody } from '@agimon-ai/po-web-dashboard/views';

import { TemplateHost, AccountPreferences, signedInWorkerOrigin } from '../../src/web/components/TemplateHost';

function template(id: string, app: InstalledWebTemplate['app']): InstalledWebTemplate {
  return { id, label: id, description: '', contractVersion: 3, pluginId: 'fixture', app };
}
const broken = template('broken', () => {
  throw new Error('render failure');
});

beforeEach(() => {
  webPluginCompositionStore.setState(() => ({ phase: 'ready', mounts: {}, template: { mount: { scope: 'host' } } }));
  dashboard.useTemplateConfiguration.mockReturnValue({ config: {} as never, loading: false, saving: false });
  // React logs the error caught by the template boundary.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('does not read template settings while a template renders', () => {
  dashboard.templates = [template('healthy', () => null)];
  render(<TemplateHost />);
  expect(document.querySelector('[data-template]')?.getAttribute('data-template')).toBe('healthy');
  expect(dashboard.useTemplateConfiguration).not.toHaveBeenCalled();
});

it('saves a recovery choice and re-reads the server template decision', async () => {
  dashboard.templates = [broken];
  render(<TemplateHost />);
  fireEvent.click(await screen.findByRole('button', { name: 'Use broken' }));
  expect(dashboard.saveTemplateDefault).toHaveBeenCalledWith('broken');
  await waitFor(() => expect(dashboard.reloadWebTemplateDecision).toHaveBeenCalledOnce());
});

it('shows a settings read failure on the recovery screen and retries it', async () => {
  dashboard.templates = [broken];
  dashboard.useTemplateConfiguration.mockReturnValue({ error: 'settings 503', loading: false, saving: false });
  render(<TemplateHost />);
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('settings 503'));
  expect(screen.getByRole('button', { name: 'Use broken' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: 'Reload configuration' }));
  expect(dashboard.refreshTemplateConfiguration).toHaveBeenCalledWith();
});

it("keeps a person's chosen backdrop and ambient fills outside the template, so they survive it failing", async () => {
  installWebPlugins([
    defineWebPlugin({
      id: 'mine',
      fills: [
        { slot: HOST_SLOTS.backdrop, id: 'sky', component: () => <i data-testid="sky" /> },
        { slot: HOST_SLOTS.backdrop, id: 'sea', component: () => <i data-testid="sea" /> },
        { slot: HOST_SLOTS.ambient, id: 'music', component: () => <i data-testid="music" /> },
      ],
    }),
  ]);
  webPluginCompositionStore.setState((state) => ({
    ...state,
    template: { backdrop: 'mine/sky', mount: { scope: 'host' } },
  }));
  try {
    dashboard.templates = [broken];
    render(<TemplateHost />);
    await screen.findByRole('button', { name: 'Use broken' });
    expect(screen.getByTestId('sky').closest('[data-po-region="backdrop"]')?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByTestId('sea')).toBeNull();
    expect(screen.getByTestId('music').closest('[hidden]')).not.toBeNull();
    expect(document.documentElement.dataset.poBackdrop).toBe('on');
    cleanup();
    expect(document.documentElement.dataset.poBackdrop).toBeUndefined();
  } finally {
    resetWebPlugins();
  }
});

it('never switches to an installed backdrop on its own', () => {
  installWebPlugins([
    defineWebPlugin({
      id: 'mine',
      fills: [{ slot: HOST_SLOTS.backdrop, id: 'sky', component: () => <i data-testid="sky" /> }],
    }),
  ]);
  try {
    dashboard.templates = [template('healthy', () => null)];
    render(<TemplateHost />);
    expect(screen.queryByTestId('sky')).toBeNull();
    expect(document.documentElement.dataset.poBackdrop).toBeUndefined();
  } finally {
    resetWebPlugins();
  }
});

it('waits for slow Worker account bootstrap and clears it on unmount', async () => {
  let settle!: (status: CloudAccountStatus) => void;
  const pending = new Promise<CloudAccountStatus>((resolve) => {
    settle = resolve;
  });
  initShellContext({ platform: 'self-host', cloud: { status: () => pending } as never });
  dashboard.templates = [template('healthy', () => null)];
  try {
    const { unmount } = render(<TemplateHost />);
    expect(shellAccountBootstrapStore.state).toEqual({ settled: false, orgName: undefined });
    await act(async () => settle({ signedIn: true, team: 'Team name', org: 'team-slug' }));
    expect(shellAccountBootstrapStore.state).toEqual({ settled: true, orgName: 'Team name' });
    unmount();
    expect(shellAccountBootstrapStore.state).toEqual({});
  } finally {
    resetShellContext();
  }
});

it('refuses a qualified paired-host providers link without fetching local providers', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const hostId = '99bbad54-8f04-43e3-9507-62fb4132364a';
  const id = `${hostId}/providers`;
  try {
    const current = settingsSection(id);
    expect(current).toMatchObject({ id, hostId });
    await act(async () => {
      render(<SettingsSectionBody current={current} />);
    });
    expect(screen.getByTestId('remote-providers-refusal').textContent).toContain(`Manage providers on ${hostId}`);
    expect(screen.getByTestId('remote-providers-refusal').textContent).toContain("Open this host's Providers");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('permits only a signed-in account on its HTTP issuer origin', () => {
  const account = { signedIn: true, issuer: window.location.origin };
  expect(signedInWorkerOrigin(account, window.location.origin)).toBe(true);
  expect(signedInWorkerOrigin({ ...account, signedIn: false }, window.location.origin)).toBe(false);
  for (const issuer of [undefined, 'bad', 'https://another.example', 'file:///tmp/a'])
    expect(signedInWorkerOrigin({ signedIn: true, issuer }, window.location.origin)).toBe(false);
});

it('renders real account YAML without a save control or PUT off-origin', async () => {
  const fetch = vi.fn(async () => Response.json({ yaml: 'subagents: {}', hash: 'hash', memberId: 'member' }));
  vi.stubGlobal('fetch', fetch);
  render(
    <AccountPreferences
      account={{ signedIn: true, issuer: 'https://another.example', org: 'personal' }}
      editable={false}
    />,
  );
  const input = await screen.findByRole('textbox', { name: 'Global settings YAML' });
  expect((input as HTMLTextAreaElement).readOnly).toBe(true);
  expect((input as HTMLTextAreaElement).value).toBe('subagents: {}');
  expect(screen.queryByRole('button', { name: 'Save preferences' })).toBeNull();
  expect(fetch.mock.calls).toHaveLength(1);
  vi.unstubAllGlobals();
});

it('saves account YAML only on the member issuer and with a fresh session check', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'personal' };
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ yaml: 'subagents: {}', hash: 'hash', memberId: 'member' }),
  );
  vi.stubGlobal('fetch', fetch);
  initShellContext({ cloud: { status: async () => account } as never });
  render(<AccountPreferences account={account} editable />);
  const input = await screen.findByRole('textbox', { name: 'Global settings YAML' });
  fireEvent.change(input, { target: { value: 'person:\n  name: Ada' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
  await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
  resetShellContext();
  vi.unstubAllGlobals();
});

it('starts a second save from the first save, whose answer carries only the new hash', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'personal' };
  let revision = 0;
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === 'PUT'
      ? Response.json({ hash: `hash-${++revision}`, updatedAt: revision })
      : Response.json({ yaml: 'subagents: {}', hash: 'hash-0', memberId: 'member' }),
  );
  vi.stubGlobal('fetch', fetch);
  initShellContext({ cloud: { status: async () => account } as never });
  render(<AccountPreferences account={account} editable />);
  const input = (await screen.findByRole('textbox', { name: 'Global settings YAML' })) as HTMLTextAreaElement;
  const save = screen.getByRole('button', { name: 'Save preferences' });
  const puts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([input]) => input as string);
  fireEvent.change(input, { target: { value: 'person:\n  name: Ada' } });
  fireEvent.click(save);
  await waitFor(() => expect(puts()).toHaveLength(1));
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(true));
  expect(input.value).toBe('person:\n  name: Ada');
  fireEvent.change(input, { target: { value: 'person:\n  name: Grace' } });
  fireEvent.click(save);
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[0]).toContain('expectedHash=hash-0');
  expect(puts()[1]).toContain('expectedHash=hash-1');
  expect(screen.queryByRole('alert')).toBeNull();
  resetShellContext();
  vi.unstubAllGlobals();
});

it('passes authoritative origin state, account editor and admitted Home hosts to templates', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        hosts: [{ hostKey: 'remote', label: 'Remote', origin: 'https://remote.example', packages: [] }],
      }),
    ),
  );
  initShellContext({
    cloud: { status: async () => ({ signedIn: true, issuer: window.location.origin, org: 'personal' }) } as never,
  });
  dashboard.templates = [
    {
      id: 'account-aware',
      label: 'Account',
      description: '',
      contractVersion: 3,
      pluginId: 'fixture',
      app: (props) => (
        <output data-testid="origin-state">
          {props.isSignedInWorkerOrigin ? 'editable' : 'read-only'}
          {props.accountSettings ? ':editor' : ''}
          {props.homeHosts?.[0]?.id === 'local' ? ':local-host' : ''}
          {props.homeHosts?.[1]?.openOnHostUrl === 'https://remote.example' ? ':remote-host' : ''}
        </output>
      ),
    },
  ];
  render(<TemplateHost />);
  await waitFor(() =>
    expect(screen.getByTestId('origin-state').textContent).toBe('editable:editor:local-host:remote-host'),
  );
  resetShellContext();
  vi.unstubAllGlobals();
});

it('does not send a PUT if the member session ended after the editor loaded', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'personal' };
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ yaml: '', hash: 'hash', memberId: 'member' }),
  );
  vi.stubGlobal('fetch', fetch);
  initShellContext({ cloud: { status: async () => ({ signedIn: false }) } as never });
  render(<AccountPreferences account={account} editable />);
  const input = await screen.findByRole('textbox', { name: 'Global settings YAML' });
  fireEvent.change(input, { target: { value: 'person:\n  name: Ada' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
  await screen.findByText(/Your draft is kept/);
  expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  resetShellContext();
  vi.unstubAllGlobals();
});

it('offers Sign in with Po on the account page only inside Po Desktop', () => {
  const { unmount } = render(<AccountPreferences account={{ signedIn: false }} editable={false} />);
  expect(screen.queryByTestId('account-po-sign-in')).toBeNull();
  unmount();
  initShellContext({ platform: 'desktop', cloud: {} as never });
  const signedOut = render(<AccountPreferences account={{ signedIn: false }} editable={false} />);
  expect(screen.getByTestId('account-po-sign-in').textContent).toContain('Sign in with Po');
  signedOut.unmount();
  render(<AccountPreferences account={{ signedIn: true, email: 'a@example.com' }} editable={false} />);
  expect(screen.getByTestId('account-po-sign-in').textContent).toBe('Manage sign-in');
  expect(screen.getByText('Signed in with Po as a@example.com.')).toBeTruthy();
  resetShellContext();
});

it('keeps the dashboard available before the first session, with or without a workspace', () => {
  const sessions = sessionsStore.state;
  const workspaces = workspacesStore.state;
  installWebPlugins([
    defineWebPlugin({
      id: 'mine',
      fills: [{ slot: HOST_SLOTS.onboardingRegion, id: 'welcome', component: () => <i data-testid="my-welcome" /> }],
    }),
  ]);
  try {
    dashboard.templates = [template('healthy', () => null)];
    sessionsStore.setState((state) => ({ ...state, hydrated: true, order: [] }));
    workspacesStore.setState((state) => ({ ...state, hydrated: true, order: [] }));
    const firstRun = render(<TemplateHost />);
    expect(screen.queryByTestId('my-welcome')).toBeNull();
    expect(document.querySelector('[data-template="healthy"]')).toBeTruthy();
    expect(screen.queryByTestId('onboarding')).toBeNull();
    firstRun.unmount();
    workspacesStore.setState((state) => ({ ...state, order: ['notes'] }));
    const withWorkspace = render(<TemplateHost missingSessionNotice={{ name: 'First' }} />);
    expect(screen.getByText('Session First was removed')).toBeTruthy();
    expect(screen.queryByTestId('my-welcome')).toBeNull();
    expect(document.querySelector('[data-template="healthy"]')).toBeTruthy();
    withWorkspace.unmount();
    sessionsStore.setState((state) => ({ ...state, order: ['po'] }));
    render(<TemplateHost />);
    expect(screen.queryByTestId('my-welcome')).toBeNull();
    expect(document.querySelector('[data-template]')?.getAttribute('data-template')).toBe('healthy');
  } finally {
    resetWebPlugins();
    sessionsStore.setState(() => sessions);
    workspacesStore.setState(() => workspaces);
  }
});

it.each([200, 403, 404, 500])(
  'admits local host management only after a valid host-table response (%s)',
  async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ hosts: [] }, { status })),
    );
    dashboard.templates = [
      template('host-aware', ({ hostManagement }) => <output data-testid="host-management">{hostManagement}</output>),
    ];
    try {
      render(<TemplateHost />);
      await waitFor(() =>
        expect(screen.getByTestId('host-management').textContent).toBe(status === 200 ? 'available' : 'unavailable'),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it('keeps host management loading until its origin capability has been checked', async () => {
  let resolveResponse!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => response),
  );
  dashboard.templates = [
    template('host-aware', ({ hostManagement }) => <output data-testid="host-management">{hostManagement}</output>),
  ];
  try {
    render(<TemplateHost />);
    expect(screen.getByTestId('host-management').textContent).toBe('loading');
    resolveResponse(Response.json({ hosts: [] }));
    await waitFor(() => expect(screen.getByTestId('host-management').textContent).toBe('available'));
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps conflict drafts, disables another save and confirms before Reload replaces them', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'personal' };
  let reads = 0;
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === 'PUT'
      ? new Response('', { status: 409 })
      : Response.json({ yaml: reads++ ? 'person: {name: New}' : '', hash: 'hash', memberId: 'member' }),
  );
  vi.stubGlobal('fetch', fetch);
  initShellContext({ cloud: { status: async () => account } as never });
  render(<AccountPreferences account={account} editable />);
  const input = (await screen.findByRole('textbox', { name: 'Global settings YAML' })) as HTMLTextAreaElement;
  const save = screen.getByRole('button', { name: 'Save preferences' });
  expect(save).toHaveProperty('disabled', true);
  fireEvent.change(input, { target: { value: 'person: {name: Draft}' } });
  fireEvent.click(save);
  await screen.findByText(/Another tab saved first/);
  expect(input.value).toBe('person: {name: Draft}');
  expect(save).toHaveProperty('disabled', true);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(reads).toBe(1);
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  await waitFor(() =>
    expect((screen.getByRole('textbox', { name: 'Global settings YAML' }) as HTMLTextAreaElement).value).toBe(
      'person: {name: New}',
    ),
  );
  confirm.mockRestore();
  resetShellContext();
  vi.unstubAllGlobals();
});

it('keeps a rejected save draft editable', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'personal' };
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === 'PUT'
      ? new Response('', { status: 400 })
      : Response.json({ yaml: 'web: {}', hash: 'h', memberId: 'm' }),
  );
  vi.stubGlobal('fetch', fetch);
  initShellContext({ cloud: { status: async () => account } as never });
  render(<AccountPreferences account={account} editable />);
  const input = (await screen.findByRole('textbox', { name: 'Global settings YAML' })) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'web: 42' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
  await screen.findByRole('alert');
  expect(input.value).toBe('web: 42');
  expect(input.readOnly).toBe(false);
  resetShellContext();
  vi.unstubAllGlobals();
});

it('never sends a save when the org changes while checking the session', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'first' };
  let finish!: (value: typeof account) => void;
  const status = new Promise<typeof account>((resolve) => {
    finish = resolve;
  });
  const fetch = vi.fn(async (_input: RequestInfo | URL) => Response.json({ yaml: '', hash: 'h', memberId: 'm' }));
  vi.stubGlobal('fetch', fetch);
  initShellContext({ cloud: { status: () => status } as never });
  const { rerender } = render(<AccountPreferences account={account} editable />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'Global settings YAML' }), {
    target: { value: 'web: {}' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
  rerender(<AccountPreferences account={{ ...account, org: 'second' }} editable />);
  finish({ ...account, org: 'second' });
  await screen.findByRole('textbox', { name: 'Global settings YAML' });
  expect(fetch.mock.calls).toHaveLength(2);
  expect(fetch.mock.calls.every(([url]) => typeof url !== 'string' || !url.includes('expectedHash'))).toBe(true);
  resetShellContext();
  vi.unstubAllGlobals();
});

it('edits the structured form into YAML, keeping every other portable key, and saves it', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'personal' };
  const original =
    'modes: [plan]\nsubagents:\n  reviewer: {model: fast}\nweb:\n  theme: dark\nnative: {tray: true}\nperson:\n  name: Ada\n';
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === 'PUT'
      ? Response.json({ hash: 'h2' })
      : Response.json({ yaml: original, hash: 'h', memberId: 'm' }),
  );
  vi.stubGlobal('fetch', fetch);
  initShellContext({ cloud: { status: async () => account } as never });
  render(<AccountPreferences account={account} editable />);
  const name = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement;
  expect(name.value).toBe('Ada');
  fireEvent.change(name, { target: { value: 'Grace' } });
  fireEvent.click(screen.getByRole('button', { name: 'Code' }));
  const yaml = screen.getByRole('textbox', { name: 'Global settings YAML' }) as HTMLTextAreaElement;
  expect(yaml.value).toBe(
    'modes: [plan, code]\nsubagents:\n  reviewer: {model: fast}\nweb:\n  theme: dark\nnative: {tray: true}\nperson:\n  name: Grace\n',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
  await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
  const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(put[1]?.body).toBe(yaml.value);
  await screen.findByText('Saved. Changes reach new sessions.');
  resetShellContext();
  vi.unstubAllGlobals();
});

it('locks the structured form read-only on Desktop and keeps Manage sign-in', async () => {
  const account = { signedIn: true, issuer: 'https://another.example', org: 'personal', email: 'a@example.com' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ yaml: 'person:\n  name: Ada\n', hash: 'h', memberId: 'm' })),
  );
  initShellContext({ platform: 'desktop', cloud: {} as never });
  render(<AccountPreferences account={account} editable={false} />);
  const name = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement;
  expect(name.readOnly).toBe(true);
  expect((screen.getByRole('button', { name: 'Code' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/Read-only on this computer/)).toBeTruthy();
  expect(screen.getByTestId('account-po-sign-in').textContent).toBe('Manage sign-in');
  expect(screen.queryByRole('button', { name: 'Save preferences' })).toBeNull();
  resetShellContext();
  vi.unstubAllGlobals();
});

it('keeps a form draft on a 409 conflict and offers Reload', async () => {
  const account = { signedIn: true, issuer: window.location.origin, org: 'personal' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PUT'
        ? new Response('', { status: 409 })
        : Response.json({ yaml: 'web: {}\n', hash: 'h', memberId: 'm' }),
    ),
  );
  initShellContext({ cloud: { status: async () => account } as never });
  render(<AccountPreferences account={account} editable />);
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  const name = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement;
  fireEvent.change(name, { target: { value: 'Draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
  await screen.findByText(/Another tab saved first/);
  expect(name.value).toBe('Draft');
  expect((screen.getByRole('textbox', { name: 'Global settings YAML' }) as HTMLTextAreaElement).value).toBe(
    'web: {}\nperson:\n  name: Draft\n',
  );
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save preferences' })).toHaveProperty('disabled', true);
  resetShellContext();
  vi.unstubAllGlobals();
});

it('rejects placeholder owners and drops signed-out identity after account and host auth changes', async () => {
  const sessions = sessionsStore.state;
  let status: CloudAccountStatus = { signedIn: true, email: 'signed-in' };
  let refresh = () => {};
  initShellContext({
    platform: 'self-host',
    cloud: {
      status: async () => status,
      onChange: (listener: () => void) => {
        refresh = listener;
      },
    } as never,
  });
  dashboard.templates = [
    template('owner', ({ ownerSignal }) => <output data-testid="owner">{JSON.stringify(ownerSignal)}</output>),
  ];
  const signal = () => JSON.parse(screen.getByTestId('owner').textContent!);
  try {
    render(<TemplateHost />);
    await act(async () => {});
    expect(signal()).toEqual({ status: 'unresolved', authGeneration: expect.any(String) });
    status = { signedIn: true, email: 'member@example.test' };
    await act(async () => refresh());
    expect(signal()).toMatchObject({
      status: 'verified-account',
      ownerKey: expect.stringContaining('member@example.test'),
    });
    const previous = signal().authGeneration;
    act(() => sessionsStore.setState((state) => ({ ...state, hostAuthOwnerEpochs: { remote: 1 } })));
    expect(signal().authGeneration).not.toBe(previous);
    status = { signedIn: false };
    await act(async () => refresh());
    expect(signal()).toEqual({ status: 'unresolved', authGeneration: expect.any(String) });
  } finally {
    cleanup();
    sessionsStore.setState(() => sessions);
    resetShellContext();
  }
});

it('does not restart the launch probe for session registry revisions', async () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  dashboard.templates = [{ ...template('outback', () => null), graphics: 'webgl2-v1' }];
  try {
    const view = render(<TemplateHost />);
    await screen.findByTestId('template-recovery');
    dashboard.revision++;
    await act(async () => view.rerender(<TemplateHost />));
    expect(context).toHaveBeenCalledOnce();
  } finally {
    dashboard.revision = 0;
    context.mockRestore();
  }
});

it('keeps a running app during a graphics check and on failure, then falls back to Elegant after withdrawal', async () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const outback = vi.fn(() => null);
  const advanced = template('advanced', () => <span>Still running</span>);
  dashboard.templates = [
    advanced,
    template('po-template-elegant', () => <span>Safe fallback</span>),
    { ...template('outback', outback), graphics: 'webgl2-v1' },
  ];
  const select = (id: string) =>
    webPluginCompositionStore.setState((state) => ({ ...state, template: { id, mount: { scope: 'host' } } }));
  try {
    select('advanced');
    const view = render(<TemplateHost />);
    expect(context).not.toHaveBeenCalled();
    act(() => {
      select('outback');
    });
    expect(screen.getByText('Still running')).toBeDefined();
    await screen.findByText(/Configured: outback. Running: advanced. WebGL2/);
    dashboard.templates = dashboard.templates.filter((entry) => entry !== advanced);
    view.rerender(<TemplateHost />);
    await screen.findByText('Safe fallback');
    expect(context).toHaveBeenCalledOnce();
    expect(outback).not.toHaveBeenCalled();
    expect(dashboard.saveTemplateDefault).not.toHaveBeenCalled();
  } finally {
    context.mockRestore();
  }
});

it('never mounts or writes an unsupported saved graphics app when recovery is the only choice', async () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const app = vi.fn(() => null);
  dashboard.templates = [{ ...template('outback', app), graphics: 'webgl2-v1' }];
  try {
    render(<TemplateHost />);
    await screen.findByTestId('template-recovery');
    expect(app).not.toHaveBeenCalled();
    expect(dashboard.saveTemplateDefault).not.toHaveBeenCalled();
  } finally {
    context.mockRestore();
  }
});

it('withdraws the previous app during a new graphics requirement even when app and ID are unchanged', async () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const existing = template('existing', () => <span>Previous version</span>);
  dashboard.templates = [existing];
  try {
    const view = render(<TemplateHost />);
    expect(screen.getByText('Previous version')).toBeDefined();
    dashboard.templates = [{ ...existing, graphics: 'webgl2-v1' }];
    view.rerender(<TemplateHost />);
    expect(screen.queryByText('Previous version')).toBeNull();
    expect(screen.getByTestId('template-loading')).toBeDefined();
    await screen.findByTestId('template-recovery');
    view.rerender(<TemplateHost />);
    expect(context).toHaveBeenCalledOnce();
  } finally {
    context.mockRestore();
  }
});
