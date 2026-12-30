// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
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

import type { AgentPluginPin, ExternalPluginsView, PluginEntry, PluginScope } from '../../src/types/plugins';
import { ExternalPluginPage } from '../../src/web/features/plugins/ExternalPluginPage';

const first: AgentPluginPin = {
  origin: 'https://po.example.test',
  package: '@example/writing-tools',
  version: '1.0.0',
  integrity: `sha512-${'A'.repeat(86)}==`,
};
const next: AgentPluginPin = { ...first, version: '2.0.0', integrity: `sha512-${'B'.repeat(86)}==` };
const entry: PluginEntry = {
  id: 'ext:writing-tools@po',
  name: 'writing-tools@po',
  description: 'Writing skills.',
  category: 'Codex and Claude',
  icon: 'puzzle',
  publisher: 'po',
  source: 'external',
  install: 'installed',
  setup: 'none',
  inPresets: [],
};
const initial: ExternalPluginsView = {
  domains: [{ name: 'writing', plugins: [entry.name] }],
  plugins: [
    {
      name: entry.name,
      version: first.version,
      installed: first,
      update: next,
      origin: { kind: 'marketplace', marketplace: 'po' },
      skills: ['draft'],
      mcpServers: [],
      hooks: 0,
      domains: ['writing'],
      enabled: true,
    },
  ],
};
const received = vi.fn();
const roots: ReturnType<typeof createRoot>[] = [];
const writes = () => wire.fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)!;
let answer: unknown;
let status = 200;
let pending: Promise<Response> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  answer = {
    ...initial,
    plugins: [{ ...initial.plugins[0], version: next.version, installed: next, update: undefined }],
  };
  status = 200;
  pending = undefined;
  wire.fetch.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST'
      ? (pending ?? Response.json(answer, { status }))
      : Response.json({ error: 'Not installed' }, { status: 404 }),
  );
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function mount(
  scope: PluginScope = { kind: 'host', label: 'Studio Mac', host: 'Studio Mac' },
  view = initial,
  workspace = true,
) {
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  let replace!: (value: ExternalPluginsView) => void;
  let replaceScope!: (value: PluginScope) => void;
  function Harness() {
    const [current, setCurrent] = useState(view);
    const [currentScope, setCurrentScope] = useState(scope);
    replace = setCurrent;
    replaceScope = setCurrentScope;
    return createElement(ExternalPluginPage, {
      entry,
      tab: 'settings',
      onTabChange: () => undefined,
      view: current,
      scope: currentScope,
      ...(workspace ? { workspace: { id: 'workspace-A', name: 'Workspace A' } } : {}),
      offline: false,
      onBack: () => undefined,
      onView: (result) => {
        received(result);
        setCurrent(result);
      },
    });
  }
  await act(async () => root.render(createElement(Harness)));
  return Object.assign(
    async (value: ExternalPluginsView) => {
      await act(async () => replace(value));
    },
    {
      changeScope: async (value: PluginScope) => {
        await act(async () => replaceScope(value));
      },
    },
  );
}

it.each(['host', 'workspace'] as const)(
  'updates only the exact confirmed pin in the selected %s scope',
  async (kind) => {
    await mount({ kind, label: kind === 'host' ? 'Studio Mac' : 'Workspace A', host: 'Studio Mac' });
    expect(writes()).toHaveLength(0);
    await act(async () => button('Review update').click());
    expect(writes()).toHaveLength(0);
    await act(async () => button('Update to 2.0.0').click());
    expect(writes()).toHaveLength(1);
    const [url, init] = writes()[0]!;
    expect(url).toBe(
      kind === 'host'
        ? '/api/plugins/plugin-settings/update'
        : '/api/workspaces/workspace-A/plugins/plugin-settings/update',
    );
    expect(JSON.parse(init.body)).toEqual({ plugin: entry.name, expected: next });
    expect(received).toHaveBeenCalledExactlyOnceWith(answer);
    expect(document.body.textContent).toContain('2.0.0');
    expect(document.body.textContent).toContain('On in writing');
    expect((answer as ExternalPluginsView).plugins[0]?.enabled).toBe(true);
    expect(button('Review update')).toBeUndefined();
  },
);

it.each(['Cancel', 'Escape'])('%s does not send any update', async (action) => {
  await mount();
  await act(async () => button('Review update').click());
  if (action === 'Cancel') await act(async () => button('Cancel').click());
  else await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(writes()).toHaveLength(0);
  expect(received).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('1.0.0');
});

it('keeps an open confirmation fixed and refuses silently refreshed candidates', async () => {
  const replace = await mount();
  await act(async () => button('Review update').click());
  const third = { ...next, version: '3.0.0' };
  await replace({ ...initial, plugins: [{ ...initial.plugins[0]!, update: third }] });
  expect(button('Update to 2.0.0').disabled).toBe(true);
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('3.0.0');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('This update changed');
  expect(writes()).toHaveLength(0);
  await act(async () => button('Cancel').click());
  await act(async () => button('Review update').click());
  await act(async () => button('Update to 3.0.0').click());
  expect(JSON.parse(writes()[0]![1].body).expected).toEqual(third);
});

it.each([409, 422])('keeps installed v1 and requires another confirmation after HTTP %s', async (code) => {
  status = code;
  answer = {
    error:
      code === 409
        ? 'The marketplace update changed.'
        : 'Po could not verify this update. The installed version is unchanged.',
  };
  await mount();
  await act(async () => button('Review update').click());
  await act(async () => button('Update to 2.0.0').click());
  expect(received).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('1.0.0');
  expect(button('Update to 2.0.0').disabled).toBe(true);
  expect(writes()).toHaveLength(1);
});

it('does not turn on a disabled plugin while updating it', async () => {
  const off = { ...initial, plugins: [{ ...initial.plugins[0]!, enabled: false, domains: [] }] };
  answer = { ...off, plugins: [{ ...off.plugins[0]!, version: next.version, installed: next, update: undefined }] };
  await mount(undefined, off);
  await act(async () => button('Review update').click());
  await act(async () => button('Update to 2.0.0').click());
  expect(writes()).toHaveLength(1);
  expect(JSON.parse(writes()[0]![1].body)).toEqual({ plugin: entry.name, expected: next });
  expect(document.body.textContent).toContain('Off');
  expect(received).toHaveBeenCalledExactlyOnceWith(answer);
  expect((answer as ExternalPluginsView).plugins[0]?.enabled).toBe(false);
});

it('refuses workspace updates without an admitted workspace instead of falling back to host', async () => {
  await mount({ kind: 'workspace', label: 'Missing workspace', host: 'Studio Mac' }, initial, false);
  expect(button('Review update').disabled).toBe(true);
  expect(writes()).toHaveLength(0);
});

it('does not offer malformed candidate pins or an authority change', async () => {
  const replace = await mount();
  for (const candidate of [
    { ...next, integrity: 'invalid' },
    { ...next, origin: 'https://elsewhere.example' },
    { ...next, package: '@other/plugin' },
  ]) {
    await replace({ ...initial, plugins: [{ ...initial.plugins[0]!, update: candidate }] });
    expect(button('Review update')).toBeUndefined();
  }
  expect(writes()).toHaveLength(0);
});

it.each([
  { label: 'a workspace', scope: { kind: 'workspace', label: 'Workspace A', host: 'Studio Mac' }, workspace: true },
  {
    label: 'an unresolved workspace',
    scope: { kind: 'workspace', label: 'Workspace A', host: 'Studio Mac' },
    workspace: false,
  },
  { label: 'another host', scope: { kind: 'host', label: 'Other Mac', host: 'Other Mac' }, workspace: true },
] satisfies { label: string; scope: PluginScope; workspace: boolean }[])(
  'does not apply a late host response after switching to $label',
  async ({ scope, workspace }) => {
    let finish!: (value: Response) => void;
    pending = new Promise((resolve) => {
      finish = resolve;
    });
    const replace = await mount(undefined, initial, workspace);
    await act(async () => button('Review update').click());
    await act(async () => button('Update to 2.0.0').click());
    await replace.changeScope(scope);
    await act(async () => finish(Response.json(answer)));
    expect(received).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('1.0.0');
    expect(writes()).toHaveLength(1);
    expect(writes()[0]![0]).toBe('/api/plugins/plugin-settings/update');
  },
);

it('does not double-submit while verification is pending', async () => {
  let finish!: (value: Response) => void;
  pending = new Promise((resolve) => {
    finish = resolve;
  });
  await mount();
  await act(async () => button('Review update').click());
  await act(async () => {
    button('Update to 2.0.0').click();
    button('Update to 2.0.0').click();
  });
  expect(writes()).toHaveLength(1);
  await act(async () => finish(Response.json(answer)));
  expect(received).toHaveBeenCalledTimes(1);
});
