// @vitest-environment jsdom
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { EnvironmentSlotProps } from '../../src/types/environmentSlot';

const catalog = {
  revision: 9,
  defaultId: 'default',
  profiles: [
    { id: 'default', label: 'Default', key: 'default' },
    { id: 'prod', label: 'Production', key: 'prod' },
  ],
};
const setting = { key: 'url', label: 'API URL', caller: 'Reports', type: 'string', revision: 7 };
const grant = {
  requestId: 'exact',
  targetId: 'prod',
  sourceId: 'default',
  caller: 'Reports',
  namespace: 'api',
  key: 'token',
  state: 'active',
  revision: 4,
  expiresAt: Date.now() + 600000,
};
async function read(path: string) {
  if (path.endsWith('/grants')) return Response.json({ grants: [grant] });
  if (path.includes('/settings/'))
    return Response.json({
      settings: [
        { ...setting, value: path.endsWith('prod') ? '' : 'base' },
        { ...setting, key: 'other', label: 'Other' },
      ],
    });
  return Response.json(catalog);
}
let root: { render(node: ReactNode): void; unmount(): void };
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const { createRoot } = await vi.importActual<{ createRoot(node: Element): typeof root }>('react-dom/client');
const { EnvironmentPanel } = await vi.importActual<{ EnvironmentPanel: ComponentType<EnvironmentSlotProps> }>(
  '../../src/extensions/(frontend)/setting/_components/EnvironmentPanel',
);
async function mount(overrides: Partial<EnvironmentSlotProps> = {}) {
  const node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
  const write = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({}));
  const select = vi.fn();
  const props: EnvironmentSlotProps = {
    environmentId: 'prod',
    canManage: true,
    query: '',
    onQueryChange: vi.fn(),
    onSelectEnvironment: select,
    onViewChange: vi.fn(),
    request: read,
    requestWithStepUp: write,
    explorer: { section: 'settings', secretCount: 0, onSectionChange: vi.fn() },
    ...overrides,
  };
  const render = async (patch: Partial<EnvironmentSlotProps>) => {
    Object.assign(props, patch);
    await act(async () => root.render(createElement(EnvironmentPanel, { ...props })));
  };
  await render({});
  return { render, props, write, select };
}
function button(name: string) {
  const found = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === name);
  if (!found) throw new Error(name + ' not found in ' + document.body.textContent);
  return found;
}
async function click(name: string) {
  await act(async () => button(name).click());
}
async function submit() {
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}
it('distinguishes empty and unset; cancels, restores focus and resets the scoped revision', async () => {
  const { write } = await mount();
  expect(document.body.textContent).toContain('Empty string · Production');
  expect(document.body.textContent).toContain('Not set · No fallback');
  expect(document.querySelector('[type=search]')).toBeNull();
  const edit = button('Edit');
  await click('Edit');
  await click('Cancel');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(document.activeElement).toBe(edit);
  await click('Reset to Default');
  expect(write).not.toHaveBeenCalled();
  await submit();
  expect(write).toHaveBeenCalledWith(
    '/api/plugins/environment/settings/prod',
    expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ caller: 'Reports', key: 'url', expectedRevision: 7 }),
    }),
  );
});
it('confirms exact grant and never touches a Vault route', async () => {
  const { write } = await mount({ explorer: { section: 'access', onSectionChange: vi.fn() } });
  await click('Revoke…');
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('exact');
  expect(write).not.toHaveBeenCalled();
  await submit();
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(
    '/api/plugins/environment/grants/exact',
    expect.objectContaining({ method: 'DELETE', body: '{"expectedRevision":4}' }),
  );
});
it('confirms host preference, protects Default and explains blocked retirement', async () => {
  const { write, select } = await mount();
  await click('Manage environments');
  expect(document.querySelectorAll('[role=dialog] button').length).toBeGreaterThan(1);
  expect(Array.from(document.querySelectorAll('button')).filter((b) => b.textContent === 'Retire')).toHaveLength(1);
  await click('Use as host preference');
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('Pinned sessions');
  expect(write).not.toHaveBeenCalled();
  await submit();
  expect(write).toHaveBeenCalledWith(
    '/api/plugins/environment/default',
    expect.objectContaining({ body: '{"profileId":"prod","expectedRevision":9}' }),
  );
  expect(select.mock.calls.every(([id]) => id === 'prod')).toBe(true);
  write.mockResolvedValueOnce(new Response(null, { status: 422 }));
  await click('Manage environments');
  await click('Retire');
  await submit();
  expect(document.querySelector('[role=alert]')?.textContent).toContain('pinned sessions');
});
it('blocks navigation and duplicate submits during a write and requires reload after conflict', async () => {
  const { write } = await mount();
  let finish!: (r: Response) => void;
  write.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await click('Edit');
  await submit();
  expect(button('Viewing: Production').disabled).toBe(true);
  expect(button('Access').disabled).toBe(true);
  await submit();
  expect(write).toHaveBeenCalledTimes(1);
  await act(async () => finish(new Response(null, { status: 409 })));
  expect(button('Edit').disabled).toBe(true);
  await click('Reload');
  expect(button('Edit').disabled).toBe(false);
});
it('reconciles uncertain writes by reading, never replaying; cancelled step-up does not save', async () => {
  const request = vi.fn(read);
  const { write } = await mount({ request });
  write.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await click('Edit');
  await submit();
  expect(document.querySelector('[role=alert]')?.textContent).toContain('refused');
  request.mockClear();
  write.mockRejectedValueOnce(new Error('transport'));
  await submit();
  expect(write).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalled();
  expect(document.body.textContent).toContain('Change not confirmed');
});
it('fences old detail responses, owner changes and Vault writes', async () => {
  let finish!: (r: Response) => void;
  const { render, write, props } = await mount({
    request: async (path) =>
      path.endsWith('/prod')
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : read(path),
  });
  expect(button('Viewing: Production').disabled).toBe(false);
  await render({ environmentId: 'default' });
  await act(async () => finish(Response.json({ settings: [] })));
  expect(button('Clear value')).toBeDefined();
  await click('Edit');
  await render({ canManage: false });
  expect(document.querySelector('form')).toBeNull();
  expect(button('Manage environments').disabled).toBe(true);
  await render({ canManage: true, explorer: { ...props.explorer!, busy: true } });
  expect(button('Viewing: Default').disabled).toBe(true);
  expect(button('Edit').disabled).toBe(true);
  expect(write).not.toHaveBeenCalled();
});
async function input(index: number, value: string) {
  const field = document.querySelectorAll('input')[index]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
it('validates duplicate labels and invalid keys on submit and creates with catalog revision', async () => {
  const { write } = await mount();
  await click('Manage environments');
  await click('New environment');
  await input(0, 'Production');
  await submit();
  expect(write).not.toHaveBeenCalled();
  expect(document.querySelector('[role=alert]')?.textContent).toContain('already exists');
  await input(0, 'QA');
  await input(1, 'BAD KEY');
  await submit();
  expect(write).not.toHaveBeenCalled();
  await input(1, 'qa');
  await submit();
  expect(write).toHaveBeenCalledWith(
    '/api/plugins/environment/profiles',
    expect.objectContaining({ method: 'POST', body: '{"key":"qa","label":"QA","expectedRevision":9}' }),
  );
});
it('preserves keyboard focus on Escape and prevents submitting when Vault starts a write', async () => {
  const { write, props, render } = await mount();
  const edit = button('Edit');
  await click('Edit');
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(document.activeElement).toBe(edit);
  await click('Edit');
  await render({ explorer: { ...props.explorer!, busy: true } });
  await submit();
  expect(write).not.toHaveBeenCalled();
  await render({ canManage: false });
  expect(document.querySelector('form')).toBeNull();
});
it('discards late tab reads and keeps selector and retry when access cannot load', async () => {
  let finish!: (r: Response) => void;
  const { render } = await mount({
    request: async (path) =>
      path.endsWith('/prod')
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : path.endsWith('/grants')
          ? new Response(null, { status: 403 })
          : read(path),
  });
  await render({ explorer: { section: 'access', onSectionChange: vi.fn() } });
  await act(async () => finish(Response.json({ settings: [] })));
  expect(button('Viewing: Production').disabled).toBe(false);
  expect(button('Retry')).toBeDefined();
  expect(document.body.textContent).not.toContain('No plugin access');
});
