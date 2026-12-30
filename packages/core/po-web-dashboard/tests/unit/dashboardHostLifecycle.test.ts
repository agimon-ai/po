// @vitest-environment jsdom
import { act, createElement, type ReactNode, type ChangeEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { HomeView } from '../../src/web/components/HomePage';
import { useSessionRail } from '../../src/web/features/sessions/useSessionRail';
import { TemplateSettings } from '../../src/web/features/settings/TemplateSettings';
import { bindWebPluginCompositions, webPluginCompositionStore } from '../../src/web/lib/pluginCompositions';
import { readSettingsConfig, writeSettingsValue } from '../../src/web/lib/settingsApi';
import { checkTemplateGraphics } from '../../src/web/lib/templateGraphics';
import { dashboardStateFor, type DashboardHostInventory } from '../../src/web/stores/dashboardStateStore';
import { newSessionStore, resetNewSessionStore } from '../../src/web/stores/newSessionStore';
import { runningTemplateStore, templateStore } from '../../src/web/stores/templateStore';
import { workspacesStore } from '../../src/web/stores/workspacesStore';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => vi.fn(),
  useRouter: () => null,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({
      location: { pathname: '/workspace/b' },
      matches: [{ routeId: 'workspace', fullPath: '/workspace/$workspaceId', params: { workspaceId: 'b' } }],
    }),
}));
vi.mock('../../src/web/lib/templateGraphics', () => ({ checkTemplateGraphics: vi.fn() }));
vi.mock('../../src/web/lib/pluginRegistry', async (original) => {
  const catalog = () => ({
    templates: ['Elegant', 'Studio', 'Outback'].map((id) => ({
      id,
      label: id,
      pluginId: id,
      graphics: id === 'Outback' ? 'webgl2-v1' : undefined,
    })),
    diagnostics: [],
  });
  return { ...(await original<object>()), webTemplateCatalog: catalog, hostWebTemplateCatalog: catalog };
});
vi.mock('../../src/web/lib/settingsApi', () => ({ readSettingsConfig: vi.fn(), writeSettingsValue: vi.fn() }));
vi.mock('@agimon-ai/po-web-components', async (original) => ({
  ...(await original<object>()),
  Select: ({
    value,
    onValueChange,
    children,
    disabled,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
    disabled: boolean;
  }) =>
    createElement(
      'select',
      {
        disabled,
        value,
        onChange: (event: ChangeEvent<HTMLSelectElement>) => onValueChange(event.currentTarget.value),
      },
      children,
    ),
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectTrigger: () => null,
  SelectItem: 'option',
}));
const host = '11111111-2222-3333-4444-555555555555';
const remote = host + '/b';
const target = 'workspace:' + remote;
const config = {
  repoRoot: '/repo',
  hashes: { host: 'h', repository: 'r' },
  values: { 'web.template': { value: 'Elegant', origin: 'host' as const, scope: 'host' as const } },
};
const entry = { config, loading: false, saving: false };
const retry = vi.fn();
const reload = vi.fn(async () => {});
let root: Root;
let node: HTMLDivElement;
function inventory(status: 'available' | 'error', connectivity: 'connected' | 'offline' | 'reconnecting' | null) {
  dashboardStateFor<DashboardHostInventory>('hosts/inventory', undefined).setState(() => ({
    status,
    retry,
    hosts: [
      { id: 'local', name: 'Desk', connectivity: 'connected' },
      ...(connectivity ? [{ id: host, name: 'Lab', connectivity, openOnHostUrl: 'https://lab.example' }] : []),
    ],
  }));
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
  workspacesStore.setState(() => ({
    hydrated: true,
    selectedId: 'a',
    order: ['a', 'b', remote],
    byId: Object.fromEntries(['a', 'b', remote].map((id) => [id, { id, root: '/repo' }])),
  }));
  inventory('available', 'connected');
  templateStore.setState(() => ({ 'workspace:a': entry, [target]: entry, host: entry }));
  webPluginCompositionStore.setState(() => ({
    phase: 'ready',
    mounts: {},
    template: { id: 'Elegant', mount: { scope: 'workspace', workspaceId: 'a' } },
  }));
  bindWebPluginCompositions({ refresh: reload, retry: reload, focusWorkspace: reload, reloadTemplate: reload });
});
afterEach(() => {
  act(() => root.unmount());
  node.remove();
  resetNewSessionStore();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function choose(value: string) {
  const select = node.querySelector('select')!;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}
function button(text: string) {
  return Array.from(node.querySelectorAll('button')).find((el) => el.textContent === text)!;
}
it('leaves rail shortcuts to editors, dialogs and composition', () => {
  function Probe() {
    useSessionRail({});
    return null;
  }
  act(() => root.render(createElement(Probe)));
  for (const target of ['input', 'select', 'dialog']) {
    const element = document.createElement(target);
    document.body.append(element);
    try {
      const event = new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true, cancelable: true });
      act(() => {
        element.dispatchEvent(event);
      });
      expect(event.defaultPrevented, target).toBe(false);
    } finally {
      element.remove();
    }
  }
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, isComposing: true }));
  });
  expect(newSessionStore.state.open).toBe(false);
});
it('targets the visible workspace with Ctrl+T even when another workspace is selected', () => {
  function Probe() {
    useSessionRail({});
    return null;
  }
  act(() => root.render(createElement(Probe)));
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true }));
  });
  expect(newSessionStore.state).toMatchObject({ open: true, workspaceId: 'b' });
});
it('keeps the Home filter through inventory errors and reconnects until confirmed removal', () => {
  act(() => root.render(createElement(HomeView)));
  expect(node.textContent).not.toContain('Connected');
  expect(node.textContent).not.toContain('Filters Home only');
  act(() => choose(host));
  act(() => inventory('error', 'reconnecting'));
  expect(node.textContent).toContain('Lab is reconnecting');
  expect(node.querySelector('select')?.value).toBe(host);
  button('Retry').click();
  expect(retry).toHaveBeenCalledOnce();
  act(() => inventory('available', null));
  act(() => inventory('available', 'connected'));
  expect(node.querySelector('select')?.value).toBe('all');
});
it('keeps a failed pick until it is retried, then loads the latest configuration on conflict', async () => {
  await act(async () => root.render(createElement(TemplateSettings)));
  expect(node.textContent).not.toContain('Launched from');
  expect(node.querySelector('[data-testid="template-scope"]')).toBeNull();
  vi.mocked(writeSettingsValue).mockResolvedValueOnce({ ok: false, stale: false, error: 'unreachable' });
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="template-Studio"]')!.click());
  expect(writeSettingsValue).toHaveBeenCalledOnce();
  expect(node.textContent).toContain('Could not apply this layout.');
  expect(node.querySelector('[data-testid="template-Studio"]')?.getAttribute('data-selected')).toBe('true');
  vi.mocked(writeSettingsValue).mockResolvedValueOnce({ ok: false, stale: true, error: 'conflict' });
  vi.mocked(readSettingsConfig).mockResolvedValueOnce({ ok: true, config });
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="template-reload"]')!.click());
  expect(writeSettingsValue).toHaveBeenCalledTimes(2);
  expect(node.textContent).not.toContain('Configuration changed');
  expect(node.querySelector('[data-testid="template-save-error"]')).toBeNull();
  expect(node.querySelector('[data-testid="template-Elegant"]')?.getAttribute('data-selected')).toBe('true');
});
it('applies a picked layout to the host at once and reloads the template decision', async () => {
  vi.mocked(writeSettingsValue).mockResolvedValue({ ok: true, config });
  await act(async () => root.render(createElement(TemplateSettings)));
  expect(node.querySelector('[data-testid="template-save"]')).toBeNull();
  expect(node.querySelector('[data-testid="template-inherit"]')).toBeNull();
  expect(node.querySelector('[data-testid="template-reload"]')).toBeNull();
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="template-Studio"]')!.click());
  expect(writeSettingsValue).toHaveBeenCalledOnce();
  expect(JSON.stringify(vi.mocked(writeSettingsValue).mock.calls[0])).not.toContain('workspace');
  expect(reload).toHaveBeenCalledOnce();
});

it('reloads the decision when explicitly selecting the configured template that is not running', async () => {
  const template = (id: string) => ({
    id,
    label: id,
    pluginId: id,
    description: id,
    contractVersion: 3 as const,
    app: () => null,
  });
  runningTemplateStore.setState(() => ({ template: template('Studio'), owner: {} }));
  try {
    await act(async () => root.render(createElement(TemplateSettings)));
    expect(node.querySelector('[data-testid="template-Elegant"]')?.getAttribute('data-selected')).toBe('true');
    expect(node.querySelector('[data-testid="template-origin"]')?.textContent).toContain('Currently using Studio');
    expect(reload).not.toHaveBeenCalled();
    await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="template-Elegant"]')!.click());
    expect(writeSettingsValue).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    // Once the running template matches the configured template, clicking it again is a no-op.
    await act(async () => runningTemplateStore.setState(() => ({ template: template('Elegant'), owner: {} })));
    await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="template-Elegant"]')!.click());
    expect(writeSettingsValue).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    act(() => runningTemplateStore.setState(() => undefined));
  }
});

it('checks compatibility on selection and applies only once graphics are ready', async () => {
  vi.mocked(writeSettingsValue).mockResolvedValue({ ok: true, config });
  await act(async () => root.render(createElement(TemplateSettings)));
  const outback = () => node.querySelector<HTMLButtonElement>('[data-testid="template-Outback"]')!;
  expect(outback().disabled).toBe(false);
  expect(checkTemplateGraphics).not.toHaveBeenCalled();
  vi.mocked(checkTemplateGraphics).mockResolvedValueOnce('unsupported').mockResolvedValue('ready');
  expect(node.textContent).not.toContain('Check compatibility');
  await act(async () => outback().click());
  expect(node.textContent).toContain('WebGL2 is unavailable');
  expect(outback().disabled).toBe(false);
  expect(writeSettingsValue).not.toHaveBeenCalled();
  await act(async () => button('Retry').click());
  expect(outback().disabled).toBe(false);
  expect(vi.mocked(checkTemplateGraphics).mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(writeSettingsValue).toHaveBeenCalledOnce();
});

it('does not apply a pick when graphics fail during save and keeps other layouts available', async () => {
  await act(async () => root.render(createElement(TemplateSettings)));
  vi.mocked(checkTemplateGraphics).mockResolvedValueOnce('ready').mockResolvedValueOnce('timeout');
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="template-Outback"]')!.click());
  expect(writeSettingsValue).not.toHaveBeenCalled();
  expect(node.querySelector('[data-testid="template-save"]')).toBeNull();
  expect(node.querySelector<HTMLButtonElement>('[data-testid="template-Elegant"]')!.disabled).toBe(false);
});
