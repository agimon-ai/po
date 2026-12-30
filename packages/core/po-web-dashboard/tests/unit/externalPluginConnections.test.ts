// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const wire = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: { fetch: wire.fetch },
  fetchWithStepUp: wire.fetch,
}));
vi.mock('../../src/web/lib/settingsApi', () => ({
  listSettingsRepositories: async () => ({ ok: true, repositories: [] }),
}));
import type { ExternalPluginsView, PluginEntry } from '../../src/types/plugins';
import { ExternalPluginPage } from '../../src/web/features/plugins/ExternalPluginPage';
import { externalServerRows } from '../../src/web/lib/catalogEntries';

const entry: PluginEntry = {
  id: 'ext:demo',
  name: 'demo',
  description: 'Example',
  category: 'Codex and Claude',
  icon: 'puzzle',
  publisher: 'Demo',
  source: 'external',
  install: 'installed',
  setup: 'none',
  inPresets: [],
};
const view: ExternalPluginsView = {
  domains: [{ name: 'writing', plugins: [] }],
  plugins: [
    {
      name: 'demo',
      origin: { kind: 'uploaded' },
      skills: [],
      mcpServers: ['linear'],
      hooks: 0,
      domains: [],
      enabled: true,
      deletable: true,
    },
  ],
};
const owner = { pluginName: 'demo', pluginId: 'a'.repeat(64) };
const auth = { name: 'linear', state: 'not-connected', oauthEligible: true, pluginOwner: owner };
const key = { ...auth, missingSecrets: ['TEST_TOKEN'] };
const buttons = (text: string) =>
  Array.from(document.querySelectorAll('button')).filter((btn) => btn.textContent?.trim() === text);
const button = (text: string) => buttons(text)[0]!;
const rowFor = (label: string) =>
  Array.from(document.querySelectorAll('li')).find((li) => li.textContent?.includes(label))!;
const rowButton = (label: string, text: string) =>
  Array.from(rowFor(label).querySelectorAll('button')).find((btn) => btn.textContent?.trim() === text)!;
const writes = () => wire.fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
let root: ReturnType<typeof createRoot>;
async function render(
  tab: 'information' | 'settings' | 'technical' = 'settings',
  offline = false,
  workspace = 'w1',
  focusDomains = false,
) {
  await act(async () =>
    root.render(
      createElement(ExternalPluginPage, {
        entry,
        view,
        scope: { kind: 'host', host: 'Mac', label: 'Mac' },
        workspace: { name: 'Studio', id: workspace },
        offline,
        tab,
        focusDomains,
        onTabChange: vi.fn(),
        onView: vi.fn(),
        onBack: vi.fn(),
      }),
    ),
  );
}
beforeEach(() => {
  wire.fetch.mockReset();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const flow = {
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  serverName: 'linear',
  repositoryId: 'w1',
  environmentId: 'work-id',
};
function mockEnvironmentWire({
  repositoryId = 'w1',
  server = auth,
  post = () => Response.json({ ...flow, status: 'completed' }),
  named,
  profiles = [{ id: 'work-id', label: 'Work' }],
  profilesStatus = 200,
}: {
  repositoryId?: string;
  server?: Record<string, unknown>;
  post?: (url: string, body: Record<string, unknown>) => Response | Promise<Response>;
  named?: (environmentId: string) => Response;
  profiles?: { id: string; label: string }[];
  profilesStatus?: number;
} = {}) {
  wire.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
      return post(url, body);
    }
    if (init?.method === 'DELETE') return Response.json({ ...flow, status: 'cancelled' });
    if (url.includes('environment') && !url.includes('repository')) {
      return profilesStatus === 200
        ? Response.json({ profiles })
        : Response.json({ error: 'Unavailable' }, { status: profilesStatus });
    }
    const environmentId = new URL(url, 'https://example.test').searchParams.get('environmentId');
    if (environmentId && named && environmentId === 'work-id') return named(environmentId);
    const signIn = {
      environmentId,
      grant: { environmentId: 'default', verifiedIdentity: { subject: 'alex', issuer: 'example.test' } },
    };
    return Response.json({ repositoryId, servers: [{ ...server, signIn }] });
  });
}
const radio = (id: string) => document.querySelector<HTMLButtonElement>('[role=radio][value="' + id + '"]')!;

it('reads per-environment status only in Settings without contacting providers and binds named sign-in', async () => {
  mockEnvironmentWire();
  await render('information');
  await render('technical');
  expect(wire.fetch).not.toHaveBeenCalled();
  await render();
  expect(document.body.textContent).toContain('Checking contacts only linear in the selected environment.');
  expect(writes()).toHaveLength(0);
  expect(rowFor('Work').textContent).toContain('Inherited from Default');
  expect(rowFor('Work').textContent).toContain('alex at example.test');
  expect(rowFor('All environments (Default)').textContent).toContain('Saved for All environments (Default)');

  await act(async () => rowButton('Work', 'Sign in').click());
  expect(writes()).toHaveLength(1);
  expect(writes()[0]![0]).toContain('/repository/authorize');
  expect(JSON.parse(writes()[0]![1].body)).toEqual({
    repositoryId: 'w1',
    environmentId: 'work-id',
    serverName: 'linear',
    expectedPluginOwner: owner,
  });
  await render('settings', true);
  expect(rowButton('Work', 'Check').disabled).toBe(true);
  expect(rowButton('Work', 'Sign in').disabled).toBe(true);
});

it('shows the pending OAuth link only in the selected environment', async () => {
  const authorizationUrl = 'https://example.test/authorize';
  mockEnvironmentWire({ post: () => Response.json({ ...flow, status: 'waiting', authorizationUrl }) });
  await render();
  await act(async () => rowButton('Work', 'Sign in').click());
  const link = rowFor('Work').querySelector('a');
  expect(link?.getAttribute('href')).toBe(authorizationUrl);
  expect(link?.textContent).toContain('Open the sign-in page');
  expect(rowFor('All environments (Default)').querySelector('a')).toBeNull();
});
it('shows unavailable/retry state when environment profiles cannot be loaded', async () => {
  mockEnvironmentWire({ profilesStatus: 500 });
  await render();
  expect(document.body.textContent).toContain('Environments could not be read');
  expect(document.body.textContent).toContain('No environments available');
  expect(button('Retry')).toBeDefined();
  expect(writes()).toHaveLength(0);

  mockEnvironmentWire({ profilesStatus: 200 });
  await act(async () => button('Retry').click());
  expect(rowFor('Work').textContent).toContain('Inherited from Default');
  expect(writes()).toHaveLength(0);
});

it('rejects name-only, wrong, malformed and ambiguous owners without leaking status', () => {
  for (const servers of [
    [{ name: 'linear', state: 'needs-auth' }],
    [{ ...auth, pluginOwner: { ...owner, pluginName: 'Demo' } }],
    [{ ...auth, pluginOwner: { ...owner, pluginId: '?' } }],
    [auth, auth],
  ]) {
    expect(externalServerRows(['linear'], { servers }, 'demo')).toEqual([
      { name: 'linear', status: 'not-checked', missingKeys: [] },
    ]);
  }
});

it('does not show a late same-name response after switching workspaces', async () => {
  let resolveProfiles!: (value: Response) => void;
  wire.fetch.mockImplementation(async (url: string) => {
    if (url.includes('environment') && !url.includes('repository')) {
      if (url.includes('w1')) {
        return new Promise<Response>((done) => {
          resolveProfiles = done;
        });
      }
      return Response.json({ profiles: [{ id: 'work-id', label: 'Work' }] });
    }
    if (url.includes('w1')) {
      return Response.json({ repositoryId: 'w1', servers: [auth] });
    }
    return Response.json({ repositoryId: 'w2', servers: [{ ...key, pluginOwner: undefined }] });
  });
  await render('settings', false, 'w1');
  await render('settings', false, 'w2');
  if (resolveProfiles) {
    await act(async () => resolveProfiles(Response.json({ profiles: [{ id: 'work-id', label: 'Work' }] })));
  }
  expect(button('Sign in')).toBeUndefined();
  expect(button('Add key')).toBeUndefined();
  expect(document.body.textContent).toContain('Unavailable');
});

async function saveKey() {
  await act(async () => rowButton('Work', 'Add key').click());
  for (const input of document.querySelectorAll<HTMLInputElement>('input[type=password]')) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'secret-draft-value');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  await act(async () => button('Save').click());
}

it.each([200, 409])(
  'pins the owner while editing a key and handles HTTP %s without automatic discovery',
  async (status) => {
    mockEnvironmentWire({
      server: key,
      post: (url) => {
        if (url.endsWith('/repository/secrets')) {
          return Response.json(
            status === 409 ? { code: 'MCP_PLUGIN_OWNER_CHANGED', error: 'owner changed' } : { name: 'TEST_TOKEN' },
            { status },
          );
        }
        return Response.json({ repositoryId: 'w1', servers: [key] });
      },
    });
    await render();
    await saveKey();
    expect(writes()).toHaveLength(1);
    expect(writes()[0]![0]).toContain('/repository/secrets');
    expect(JSON.parse(writes()[0]![1].body)).toMatchObject({
      environmentId: 'work-id',
      name: 'TEST_TOKEN',
      serverName: 'linear',
      expectedPluginOwner: owner,
    });
    expect(document.querySelector('input[type=password]')).toBeNull();
    if (status === 409) {
      expect(document.body.textContent).toContain('Nothing was saved');
      expect(button('Add key')).toBeUndefined();
      expect(rowButton('Work', 'Check').disabled).toBe(true);
    }
  },
);

it('runs scoped per-environment check with repository, environment, server and owner', async () => {
  mockEnvironmentWire({
    post: (url, body) => {
      if (url.endsWith('/repository/discover')) {
        expect(body).toEqual({
          repositoryId: 'w1',
          environmentId: 'work-id',
          serverName: 'linear',
          expectedPluginOwner: owner,
        });
        return Response.json({
          repositoryId: 'w1',
          servers: [
            {
              ...auth,
              state: 'connected',
              signIn: {
                environmentId: 'work-id',
                grant: {
                  environmentId: 'work-id',
                  verifiedIdentity: { subject: 'alex', issuer: 'example.test' },
                },
              },
            },
          ],
        });
      }
      return Response.json({ ...flow, status: 'completed' });
    },
  });
  await render();
  expect(writes()).toHaveLength(0);
  await act(async () => rowButton('Work', 'Check').click());
  expect(writes()).toHaveLength(1);
  expect(writes()[0]![0]).toContain('/repository/discover');
  expect(rowFor('Work').textContent).toContain('Connected');
  expect(rowFor('Work').textContent).toContain('Saved for Work');
  expect(rowFor('Work').textContent).toContain('Replace sign-in');
});

it('marks server unavailable when scoped check reports owner changed', async () => {
  mockEnvironmentWire({
    post: () => Response.json({ code: 'MCP_PLUGIN_OWNER_CHANGED', error: 'changed' }, { status: 409 }),
  });
  await render();
  await act(async () => rowButton('Work', 'Check').click());
  expect(document.body.textContent).toContain('This server changed');
  expect(rowFor('Work').textContent).toContain('Unavailable');
  expect(rowButton('Work', 'Check').disabled).toBe(true);
  expect(button('Sign in')).toBeUndefined();
});

it('returns focus to Delete after cancellation without a write', async () => {
  mockEnvironmentWire({ profiles: [] });
  await render();
  const trigger = button('Delete plugin');
  await act(async () => trigger.click());
  await act(async () => button('Cancel').click());
  await act(async () => new Promise<void>((done) => setTimeout(done, 5)));
  expect(document.activeElement).toBe(trigger);
  expect(writes()).toHaveLength(0);
});

it('blocks duplicate sign-in and requires recheck after an owner conflict', async () => {
  let resolve!: (value: Response) => void;
  mockEnvironmentWire({
    post: () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  });
  await render();
  await act(async () => {
    rowButton('Work', 'Sign in').click();
    rowButton('Work', 'Sign in').click();
  });
  expect(writes()).toHaveLength(1);
  expect(rowButton('Work', 'Check').disabled).toBe(true);
  expect(button('Delete plugin').disabled).toBe(true);
  await act(async () =>
    resolve(Response.json({ code: 'MCP_PLUGIN_OWNER_CHANGED', error: 'changed' }, { status: 409 })),
  );
  expect(document.body.textContent).toContain('Nothing was saved');
  expect(button('Sign in')).toBeUndefined();
  expect(rowButton('Work', 'Check').disabled).toBe(true);
});

it('keeps a failed key draft private in one scope and discards it on switching', async () => {
  mockEnvironmentWire({
    server: key,
    post: () => Response.json({ error: 'Denied' }, { status: 403 }),
  });
  await render();
  await saveKey();
  expect(document.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('secret-draft-value');
  expect(document.body.textContent).not.toContain('secret-draft-value');
  await render('settings', false, 'w2');
  expect(document.querySelector('input[type=password]')).toBeNull();
  expect(writes()).toHaveLength(1);
});

it('keeps verified results across tabs, refreshes after reconnect and does not contact servers automatically', async () => {
  let useKey = false;
  wire.fetch.mockImplementation(async (url: string) => {
    if (url.includes('environment') && !url.includes('repository')) {
      return Response.json({ profiles: [{ id: 'work-id', label: 'Work' }] });
    }
    return Response.json({ repositoryId: 'w1', servers: [useKey ? key : auth] });
  });
  await render();
  const initialCalls = wire.fetch.mock.calls.length;
  await render('information');
  await render();
  expect(rowButton('Work', 'Sign in')).toBeDefined();
  expect(wire.fetch).toHaveBeenCalledTimes(initialCalls);
  useKey = true;
  await render('settings', true);
  await render();
  expect(rowButton('Work', 'Add key')).toBeDefined();
  expect(writes()).toHaveLength(0);
});

it('reports partial completion and stops at the first changed owner', async () => {
  let calls = 0;
  mockEnvironmentWire({
    server: { ...key, missingSecrets: ['FIRST_KEY', 'NEXT_KEY', 'LAST_KEY'] },
    post: () => {
      calls++;
      if (calls === 1) return Response.json({ name: 'FIRST_KEY' });
      return Response.json({ code: 'MCP_PLUGIN_OWNER_CHANGED', error: 'changed' }, { status: 409 });
    },
  });
  await render();
  await saveKey();
  expect(writes().map(([, init]) => JSON.parse(init.body).name)).toEqual(['FIRST_KEY', 'NEXT_KEY']);
  expect(document.body.textContent).toContain('Earlier keys were saved');
  expect(document.body.textContent).not.toContain('Nothing was saved');
});

it('focuses the domain controls for a legacy bookmark without checking servers', async () => {
  await render('technical', false, 'w1', true);
  expect(document.activeElement?.id).toBe('domains');
  expect(document.querySelector('[role=tab][aria-selected=true]')?.textContent).toBe('Technical');
  expect(wire.fetch).not.toHaveBeenCalled();
});

it('ignores duplicate domain actions and stops on a denied change', async () => {
  wire.fetch.mockResolvedValueOnce(Response.json({ error: 'Denied' }, { status: 403 }));
  await render('technical');
  const writing = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="writing"]')!;
  await act(async () => {
    writing.click();
    writing.click();
  });
  expect(writes()).toHaveLength(1);
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Denied');
  expect(writing.disabled).toBe(false);
});

it('confirms explicit Default separately and can cancel before starting', async () => {
  mockEnvironmentWire({
    post: () => Response.json({ ...flow, environmentId: 'default', status: 'completed' }),
  });
  await render();
  await act(async () => rowButton('All environments (Default)', 'Replace sign-in').click());
  expect(writes()).toHaveLength(0);
  expect(radio('default').getAttribute('aria-checked')).toBe('true');
  expect(document.body.textContent).toContain('Existing overrides stay in place');
  await act(async () => button('Cancel').click());
  expect(writes()).toHaveLength(0);

  await act(async () => rowButton('All environments (Default)', 'Replace sign-in').click());
  await act(async () => button('Continue to linear').click());
  expect(writes()).toHaveLength(1);
  expect(JSON.parse(writes()[0]![1].body)).toEqual({
    repositoryId: 'w1',
    serverName: 'linear',
    expectedPluginOwner: owner,
    environmentId: 'default',
  });
});

it('disables an unavailable named environment without silently choosing Default', async () => {
  mockEnvironmentWire({
    named: () => Response.json({ error: 'Gone' }, { status: 404 }),
  });
  await render();
  expect(rowFor('Work').textContent).toContain('Unavailable');
  expect(rowButton('Work', 'Check').disabled).toBe(true);
  expect(
    Array.from(rowFor('Work').querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Sign in'),
  ).toBeUndefined();
  expect(writes()).toHaveLength(0);
});

it('allows retry after expiry, cancels the selected pending flow and never discovers', async () => {
  let tries = 0;
  mockEnvironmentWire({
    post: () => Response.json({ ...flow, status: tries++ ? 'waiting' : 'expired' }),
  });
  await render();
  await act(async () => rowButton('Work', 'Sign in').click());
  expect(document.body.textContent).toContain('ended');
  await act(async () => rowButton('Work', 'Sign in').click());
  expect(document.body.textContent).toContain('Waiting for linear sign-in for Work');
  await act(async () => rowButton('Work', 'Cancel').click());
  expect(wire.fetch.mock.calls.at(-1)?.[0]).toContain('/repository/authorize/' + flow.id);
  expect(wire.fetch.mock.calls.at(-1)?.[1]).toEqual({ method: 'DELETE' });
  expect(rowButton('Work', 'Sign in').disabled).toBe(false);
  expect(writes()).toHaveLength(2);
});

it('ignores mismatched authorization destinations', async () => {
  mockEnvironmentWire({
    post: () =>
      Response.json({ ...flow, status: 'waiting', environmentId: 'default', authorizationUrl: 'https://wrong.test' }),
  });
  await render();
  await act(async () => rowButton('Work', 'Sign in').click());
  expect(document.body.textContent).toContain('could not verify this sign-in');
  expect(document.querySelector('a[href*=wrong]')).toBeNull();
});

it('requires positive eligibility and prioritizes missing keys', async () => {
  for (const server of [{ ...auth, state: 'needs-auth', oauthEligible: false }, key]) {
    mockEnvironmentWire({ repositoryId: String(server.state), server });
    await render('settings', false, String(server.state));
    expect(button('Sign in')).toBeUndefined();
  }
  expect(button('Add key')).toBeDefined();
});

it('discards a late provider link after switching workspaces', async () => {
  let finish!: (response: Response) => void;
  wire.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return new Promise<Response>((done) => {
        finish = done;
      });
    }
    if (url.includes('environment') && !url.includes('repository')) {
      return Response.json({ profiles: [{ id: 'work-id', label: 'Work' }] });
    }
    const repositoryId = url.includes('/w2/') ? 'w2' : 'w1';
    const environmentId = new URL(url, 'https://example.test').searchParams.get('environmentId');
    return Response.json({
      repositoryId,
      servers: [
        {
          ...auth,
          signIn: {
            environmentId,
            grant: { environmentId: 'default', verifiedIdentity: { subject: 'alex', issuer: 'acme.test' } },
          },
        },
      ],
    });
  });
  await render();
  await act(async () => rowButton('Work', 'Sign in').click());
  await render('settings', false, 'w2');
  await act(async () => finish(Response.json({ ...flow, status: 'waiting', authorizationUrl: 'https://stale.test' })));
  expect(document.querySelector('a[href*=stale]')).toBeNull();
  expect(rowButton('Work', 'Sign in').disabled).toBe(false);
});

it('polls only the selected flow and ignores a delayed response after cancellation', async () => {
  mockEnvironmentWire({
    post: () => Response.json({ ...flow, status: 'starting' }),
  });
  await render();
  vi.useFakeTimers();
  try {
    await act(async () => rowButton('Work', 'Sign in').click());
    let finish!: (response: Response) => void;
    wire.fetch.mockReturnValueOnce(
      new Promise<Response>((done) => {
        finish = done;
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(wire.fetch.mock.calls.at(-1)?.[0]).toContain('/repository/authorize/' + flow.id);
    await act(async () => rowButton('Work', 'Cancel').click());
    await act(async () =>
      finish(Response.json({ ...flow, status: 'waiting', authorizationUrl: 'https://stale.test' })),
    );
    expect(document.querySelector('a[href*=stale]')).toBeNull();
    expect(rowButton('Work', 'Sign in').disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('releases the pending state if the hub no longer has the flow', async () => {
  mockEnvironmentWire({
    post: () => Response.json({ ...flow, status: 'waiting' }),
  });
  await render();
  await act(async () => rowButton('Work', 'Sign in').click());
  wire.fetch.mockResolvedValueOnce(Response.json({ error: 'Flow not found' }, { status: 404 }));
  await act(async () => rowButton('Work', 'Cancel').click());
  expect(document.body.textContent).toContain('Flow not found');
  expect(rowButton('Work', 'Sign in').disabled).toBe(false);
});
