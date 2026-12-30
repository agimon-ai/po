/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { VaultSecretDialog, VaultSecrets, VaultProtectionCard } = await vi.importActual<
  Record<'VaultSecretDialog' | 'VaultSecrets' | 'VaultProtectionCard', ComponentType<Record<string, unknown>>>
>('../../src/extensions/(frontend)/setting/_components/VaultExplorerView');
let root: { render(node: ReactNode): void; unmount(): void };
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { createRoot } = await vi.importActual<{ createRoot(node: Element): typeof root }>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function button(label: string) {
  const node = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label);
  if (!node) throw new Error('Missing ' + label);
  return node;
}

it('focuses the password, guards form submission, and restores the opener after Escape', async () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  const onSubmit = vi.fn();
  const onCancel = vi.fn(() => root.render(null));
  const props = {
    kind: 'override',
    title: 'Override',
    description: 'Keep Default unchanged',
    confirm: 'Save',
    canManage: true,
    draft: { namespace: 'svc', key: 'name', value: '' },
    onSubmit,
    onCancel,
    onDraftChange: vi.fn(),
  };
  async function render(extra: Record<string, unknown>) {
    await act(async () => root.render(createElement(VaultSecretDialog, { ...props, ...extra })));
  }
  await render({});
  const field = document.querySelector<HTMLInputElement>('input[type=password]')!;
  expect(document.activeElement).toBe(field);
  expect(field.autocomplete).toBe('new-password');
  expect(field.getAttribute('spellcheck')).toBe('false');
  const draft = { ...props.draft, value: 'fresh' };
  for (const state of [
    {},
    { draft, busy: true },
    { draft, canManage: false },
    { draft, draftError: { field: 'value', message: 'Try again' } },
  ]) {
    await render(state);
    expect(button('Save').disabled).toBe(true);
    await act(async () => field.form!.requestSubmit());
    expect(onSubmit).not.toHaveBeenCalled();
  }
  await render({ draft });
  await act(async () => field.form!.requestSubmit());
  expect(onSubmit).toHaveBeenCalledOnce();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(onCancel).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(document.activeElement).toBe(opener));
});

it('shows inline and desktop sources, blocks read-only actions and clears an unmatched query', async () => {
  const onQueryChange = vi.fn();
  const onOverride = vi.fn();
  const onAdd = vi.fn();
  const onRetry = vi.fn();
  const row = {
    name: 'svc',
    key: 'name',
    id: 'row',
    inherited: true,
    source: 'From Default',
    updated: 'Today',
    onOverride,
  };
  const props = { scope: 'Team', query: '', onQueryChange, onAdd, onRetry, total: 1, rows: [row], canManage: false };
  async function render(extra: Record<string, unknown>) {
    await act(async () => root.render(createElement(VaultSecrets, { ...props, ...extra })));
  }
  await render({});
  expect(document.body.textContent?.match(/From Default/g)).toHaveLength(2);
  button('Override').click();
  button('Add secret').click();
  expect(onOverride).not.toHaveBeenCalled();
  expect(onAdd).not.toHaveBeenCalled();
  await render({ canManage: true });
  button('Override').click();
  expect(onOverride).toHaveBeenCalledOnce();
  button('Add secret').click();
  expect(onAdd).toHaveBeenCalledOnce();
  await render({ rows: [], query: 'missing' });
  button('Clear search').click();
  expect(onQueryChange).toHaveBeenCalledWith('');
  await render({ total: 0, rows: [] });
  expect(document.body.textContent).toContain('No secrets in Team');
  await render({ loading: true });
  expect(document.body.textContent).toContain('Loading secrets');
  await render({ error: 'Offline' });
  expect(document.body.textContent).not.toContain('svc');
  button('Retry').click();
  expect(onRetry).toHaveBeenCalledOnce();
});

it('discloses protection details on request', async () => {
  await act(async () =>
    root.render(
      createElement(VaultProtectionCard, { title: 'Checking', description: 'Please wait', details: 'Not ready yet' }),
    ),
  );
  expect(button('Details').getAttribute('aria-expanded')).toBe('false');
  await act(async () => button('Details').click());
  expect(document.body.textContent).toContain('Not ready yet');
  expect(button('Hide').getAttribute('aria-expanded')).toBe('true');
});

it.each(['Replace', 'Move', 'Remove'])('restores Manage after %s closes', async (label) => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const onSubmit = vi.fn(() => render(false));
  const open = () => render(true);
  const row = {
    name: 'svc',
    key: 'name',
    id: 'row',
    source: 'Team',
    updated: 'Today',
    onReplace: open,
    onMove: open,
    onRemove: open,
  };
  const props = {
    scope: 'Team',
    query: '',
    onQueryChange: vi.fn(),
    onAdd: vi.fn(),
    onRetry: vi.fn(),
    total: 1,
    rows: [row],
    canManage: true,
  };
  function render(show: boolean) {
    root.render([
      createElement(VaultSecrets, { ...props, key: 'list' }),
      show
        ? createElement(VaultSecretDialog, {
            key: 'dialog',
            kind: label.toLowerCase(),
            title: label,
            description: 'Team',
            confirm: 'Confirm',
            canManage: true,
            draft: { namespace: 'svc', key: 'name', value: '' },
            onSubmit,
            onCancel: () => render(false),
            onDraftChange: vi.fn(),
          })
        : null,
    ]);
  }
  await act(async () => render(false));
  const trigger = button('Manage');
  trigger.focus();
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role=menuitem]')).find(
    (el) => el.textContent === label,
  )!;
  await act(async () => {
    item.focus();
    item.click();
  });
  if (label === 'Replace') expect(document.activeElement?.getAttribute('type')).toBe('password');
  await act(async () => button(label === 'Replace' ? 'Cancel' : 'Confirm').click());
  expect(onSubmit).toHaveBeenCalledTimes(label === 'Replace' ? 0 : 1);
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
});
