/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

// The root tsconfig excludes frontend TSX, so the props are typed loosely here; the web typecheck covers the view.
type VaultLayersViewProps = Record<string, unknown>;

// The view is TSX and the root tsconfig excludes frontend sources, so load it at runtime only.
const { VaultLayersView } = await vi.importActual<{ VaultLayersView: ComponentType<VaultLayersViewProps> }>(
  '../../src/extensions/(frontend)/setting/_components/VaultLayersView',
);
type Root = { render(node: unknown): void; unmount(): void };
const { createRoot } = await vi.importActual<{ createRoot(node: Element): Root }>('react-dom/client');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

function show(props: VaultLayersViewProps) {
  if (!host) {
    host = document.createElement('div');
    document.body.append(host);
  }
  root ??= createRoot(host);
  act(() => root!.render(createElement(VaultLayersView, props)));
}
const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((element) => element.textContent === label)!;

function props(overrides: Partial<VaultLayersViewProps> = {}): VaultLayersViewProps {
  return {
    owners: [
      { id: 'profile', label: 'Profile', hint: 'Only sessions using this agent profile' },
      { id: 'user', label: 'You', hint: 'Follows you to any host' },
      { id: 'workspace', label: 'Workspace', hint: 'Only sessions in this workspace' },
      { id: 'host', label: 'Host', hint: 'Everyone on this host' },
    ],
    targets: {
      workspace: { label: 'Which workspace', choices: [{ id: 'ws-1', label: 'po-example' }], empty: 'No workspaces' },
      profile: { label: 'Which profile', choices: [], empty: 'No agent profiles are available to this page yet.' },
    },
    environments: [
      { id: 'prod', label: 'Production' },
      { id: 'default', label: 'Default' },
    ],
    path: '',
    canManage: true,
    t: (_key: string, fallback: string) => fallback,
    onOwner: vi.fn(),
    onTarget: vi.fn(),
    onEnvironment: vi.fn(),
    onOpen: vi.fn(),
    onDialogChange: vi.fn(),
    onDialogSubmit: vi.fn(),
    onDialogCancel: vi.fn(),
    onHide: vi.fn(),
    onUnhide: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
}

it('reveals one picker level at a time', () => {
  show(props());
  expect(text()).toContain('Who it belongs to');
  expect(text()).not.toContain('Which workspace');
  expect(text()).not.toContain('Environment');
  expect(text()).toContain('Pick a layer to see and change its secrets.');
  show(props({ owner: 'workspace' }));
  expect(text()).toContain('Which workspace');
  expect(text()).not.toContain('Environment');
  show(props({ owner: 'workspace', target: 'ws-1' }));
  expect(text()).toContain('Environment');
  show(props({ owner: 'host' }));
  expect(text()).not.toContain('Which workspace');
  expect(text()).toContain('Environment');
  show(props({ owner: 'profile' }));
  expect(text()).toContain('No agent profiles are available to this page yet.');
});

it('offers layer actions by row source and disables writes offline', () => {
  const hide = vi.fn();
  const open = vi.fn();
  const rows = [
    { key: 'A', source: 'Inherited from Host · Default', own: false, masked: false, revision: 1 },
    { key: 'B', source: 'Set in this layer', own: true, masked: false, revision: 2 },
    { key: 'C', source: 'Hidden here · lower values are not used', own: true, masked: true, revision: 3 },
  ];
  show(props({ owner: 'host', environment: 'default', path: 'Host › Default', rows, onHide: hide, onOpen: open }));
  act(() => button('Hide here').click());
  expect(hide).toHaveBeenCalledWith(rows[0]);
  act(() => button('Replace').click());
  expect(open).toHaveBeenCalledWith('replace', 'B');
  expect(button('Unhide')).toBeTruthy();
  expect(button('Add secret to Host · Default')).toBeTruthy();
  show(props({ owner: 'user', environment: 'default', path: 'You › Default', rows, offline: true }));
  expect(text()).toContain('Your account is offline');
  expect(button('Override here').disabled).toBe(true);
});
