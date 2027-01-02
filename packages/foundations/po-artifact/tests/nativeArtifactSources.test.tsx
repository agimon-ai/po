/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  fetchArtifacts: vi.fn(),
  fetchArtifactMedia: vi.fn(),
  fetchArtifactActions: vi.fn(),
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (fn: unknown) =>
      typeof fn === 'function'
        ? fn({
            colors: {},
            fontFamily: { sans: 'sans', mono: 'mono' },
            fontSize: { xs: 11, sm: 13, base: 14 },
            radius: { sm: 4, md: 8 },
            borderRadius: { sm: 4, md: 8 },
            spacing: (n: number) => n * 4,
          })
        : fn,
  },
}));
vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Image: () => createElement('img'),
  Pressable: (props: Record<string, unknown>) =>
    createElement(
      'button',
      {
        role: props.accessibilityRole as string | undefined,
        'aria-label': props.accessibilityLabel as string | undefined,
        onClick: props.onPress as (() => void) | undefined,
      },
      props.children as ReactNode,
    ),
}));
vi.mock('@agimon-ai/po-native-components', async () => {
  const text = await import('@agimon-ai/po-web-components/text');
  const Icon = () => null;
  return {
    ...text,
    ActivityIcon: Icon,
    ArrowUpRightIcon: Icon,
    ChevronDownIcon: Icon,
    Dot: () => createElement('span', { 'data-testid': 'unseen-dot' }),
    EmptyState: ({ title }: { title: string }) => createElement('div', null, title),
    FileIcon: Icon,
    FileList: ({ label, items }: { label: string; items: readonly { path: string }[] }) =>
      createElement('div', { 'data-filelist': label }, items.map((i) => i.path).join(',')),
    FolderIcon: Icon,
    ImageIcon: Icon,
    InfoStrip: ({ message, actionLabel, onAction }: { message: string; actionLabel?: string; onAction?: () => void }) =>
      createElement(
        'div',
        null,
        message,
        actionLabel ? createElement('button', { onClick: onAction }, actionLabel) : null,
      ),
    Input: ({
      value,
      onChangeText,
      placeholder,
    }: {
      value?: string;
      onChangeText?: (v: string) => void;
      placeholder?: string;
    }) =>
      createElement('input', {
        value,
        placeholder,
        onChange: (e: Event) => onChangeText?.((e.target as HTMLInputElement).value),
      }),
    KebabIcon: Icon,
    LoadingState: ({ label }: { label: string }) => createElement('div', null, label),
    SectionLabel: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-sheet': 'open' }, children) : null,
    SheetBody: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SheetContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    Button: ({
      children,
      onPress,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
    }) => createElement('button', { 'aria-label': accessibilityLabel, onClick: onPress }, children),
    useBoundedFileSave: () => ({ canSave: false, saving: false, save: vi.fn(), cancel: vi.fn() }),
    fontOf: () => 'sans',
  };
});
vi.mock('../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi.native', async (orig) => ({
  ...(await orig<typeof import('../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi.native')>()),
  fetchArtifacts: apiMocks.fetchArtifacts,
  fetchArtifactMedia: apiMocks.fetchArtifactMedia,
  fetchArtifactActions: apiMocks.fetchArtifactActions,
}));

import { NativeArtifactSourceGroup } from '../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactSourcesView.native';
import { ArtifactsPanel } from '../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsPanel.native';
import {
  nativeArtifactBrowse,
  selectNativeArtifactBrowse,
  setNativeArtifactScrollAnchor,
  updateNativeArtifactBrowse,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsBrowseStore.native';
import { resolveScrollAnchorIndex } from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactSources';
import {
  artifactLayout,
  artifacts,
  artifactsChannel,
  artifactSeen,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore.native';

const IconStub = () => null;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  apiMocks.fetchArtifactActions.mockResolvedValue({ reveal: false, share: false });
  apiMocks.fetchArtifacts.mockImplementation(async (_sid: string, _signal: unknown, scope?: string) => {
    if (scope === 'temporary') {
      return {
        items: [{ path: 'scratch.canvas.json', name: 'scratch.canvas.json', size: 12, modifiedAt: 9999 }],
      };
    }
    if (scope === 'linked') {
      return {
        items: [{ path: 'child1/report.md', name: 'report.md', size: 20, modifiedAt: 500 }],
        linked: [{ id: 'child1', name: 'Worker' }],
      };
    }
    return { items: artifacts.select(artifacts.store.state, _sid).items };
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  artifacts.reset();
  artifactLayout.reset();
  artifactSeen.reset();
  nativeArtifactBrowse.reset();
  vi.clearAllMocks();
});

describe('native ArtifactsPanel source browser', () => {
  it('says the list is incomplete only when the server cut it short', async () => {
    const notice = 'Too many files to show them all. Search only covers the files listed here.';
    const items = [{ path: 'a.md', name: 'a.md', size: 1, modifiedAt: 1 }];
    for (const truncated of [false, true]) {
      apiMocks.fetchArtifacts.mockImplementation(async (_sid: string, _signal: unknown, scope?: string) =>
        scope === undefined || scope === 'artifacts'
          ? { items, ...(truncated ? { truncated: true } : {}) }
          : { items: [], linked: [] },
      );
      artifactsChannel.apply('host-a:s1', { items, ...(truncated ? { truncated: true } : {}) });
      await act(async () =>
        root.render(
          createElement(ArtifactsPanel, {
            sessionId: 'host-a:s1',
            slotData: () => [],
            openTransientTab: vi.fn(),
          } as never),
        ),
      );
      await act(async () => {});
      expect(host.textContent?.includes(notice)).toBe(truncated);
    }
  });

  it('shows Recent (6-item cap + Show all), one menu item per installed fill, excludes temporary from counts/Recent, and restores scroll anchors', async () => {
    const sessionItems = Array.from({ length: 8 }, (_, index) => ({
      path: index === 0 ? 'boards/main.canvas.json' : index === 1 ? 'plans/plan-1.md' : `doc-${index}.md`,
      name: index === 0 ? 'main.canvas.json' : index === 1 ? 'plan-1.md' : `doc-${index}.md`,
      size: 100,
      modifiedAt: 1000 + index * 10,
    }));
    artifactsChannel.apply('host-a:s1', { items: sessionItems });

    const canvasFill = {
      pluginId: 'infinite-canvas',
      id: 'infinite-canvas',
      order: 1,
      data: {
        version: 1,
        label: 'Infinite canvas',
        icon: IconStub,
        folders: [],
        match: (p: string) => p.endsWith('.canvas.json'),
        temporary: true as const,
        panel: ({
          items,
          Row,
        }: {
          items: readonly { path: string; name: string; size: number; modifiedAt: number }[];
          Row: React.ComponentType<{
            item: { path: string; name: string; size: number; modifiedAt: number };
            label: string;
          }>;
        }) =>
          createElement(
            'div',
            { 'data-panel': 'canvas' },
            items.map((item) => createElement(Row, { key: item.path, item, label: item.name })),
          ),
      },
    };
    const plansFill = {
      pluginId: 'plan',
      id: 'plan',
      order: 2,
      data: {
        version: 1,
        label: 'Plans',
        icon: IconStub,
        folders: ['plans'],
        panel: ({
          items,
          Row,
        }: {
          items: readonly { path: string; name: string; size: number; modifiedAt: number }[];
          Row: React.ComponentType<{
            item: { path: string; name: string; size: number; modifiedAt: number };
            label: string;
          }>;
        }) =>
          createElement(
            'div',
            { 'data-panel': 'plans' },
            items.map((item) => createElement(Row, { key: item.path, item, label: item.name })),
          ),
      },
    };
    const slotData = () => [canvasFill, plansFill];
    const openTransientTab = vi.fn();

    await act(async () => {
      root.render(
        createElement(ArtifactsPanel, {
          sessionId: 'host-a:s1',
          slotData,
          openTransientTab,
          fileTabFor: () => undefined,
        } as never),
      );
    });

    // Recent defaults to 6 items and excludes temporary:scratch.canvas.json
    expect(host.textContent).not.toContain('scratch.canvas.json');
    expect(host.textContent).toContain('Show all 8');
    const showAllBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Show all 8'));
    expect(showAllBtn).toBeTruthy();
    await act(async () => showAllBtn!.click());
    expect(host.textContent).toContain('Show fewer');

    // Open source switcher menu: verify one individual menu item per installed fill + session-only count
    const trigger = [...host.querySelectorAll('button')].find((b) =>
      b.getAttribute('aria-label')?.includes('switch artifact source'),
    );
    expect(trigger).toBeTruthy();
    await act(async () => trigger!.click());
    const menuItems = [...host.querySelectorAll('[role="menuitem"]')].map((el) => el.getAttribute('aria-label'));
    expect(menuItems).toEqual(['Recent', 'Infinite canvas', 'Plans', 'Files', 'Linked']);

    // Infinite canvas count is strictly 1 (claimed session artifact only; temporary scratch excluded)
    const canvasMenuItem = [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.getAttribute('aria-label') === 'Infinite canvas',
    );
    expect(canvasMenuItem?.textContent).toContain('1');
    await act(async () => canvasMenuItem!.click());
    // Inside Infinite canvas panel, both session board and temporary scratch board appear
    expect(host.textContent).toContain('main.canvas.json');
    expect(host.textContent).toContain('scratch.canvas.json');

    // Opening a row saves its scroll anchor per [qualifiedSessionId, sourceKey], isolated across sessions
    const mainBtn = [...host.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === 'main.canvas.json',
    );
    await act(async () => mainBtn!.click());
    expect(openTransientTab).toHaveBeenCalledTimes(1);
    const s1Browse = selectNativeArtifactBrowse(nativeArtifactBrowse.store.state, 'host-a:s1');
    expect(s1Browse.scrollAnchorBySource['infinite-canvas:infinite-canvas']).toBe('boards/main.canvas.json');
    const s2Browse = selectNativeArtifactBrowse(nativeArtifactBrowse.store.state, 'host-b:s2');
    expect(s2Browse.sourceId).toBeNull();
    expect(s2Browse.scrollAnchorBySource).toEqual({});

    // Scroll anchor resolution finds saved row and falls back to 0 when the row disappears
    expect(resolveScrollAnchorIndex(['a.md', 'boards/main.canvas.json', 'c.md'], 'boards/main.canvas.json')).toBe(1);
    expect(resolveScrollAnchorIndex(['a.md', 'c.md'], 'boards/main.canvas.json')).toBe(0);

    // Session switch isolation in browse store
    updateNativeArtifactBrowse('host-b:s2', (cur) => ({ ...cur, sourceId: 'plan:plan' }));
    setNativeArtifactScrollAnchor('host-b:s2', 'plan:plan', 'plans/p2.md');
    expect(selectNativeArtifactBrowse(nativeArtifactBrowse.store.state, 'host-a:s1').sourceId).toBe(
      'infinite-canvas:infinite-canvas',
    );
    expect(selectNativeArtifactBrowse(nativeArtifactBrowse.store.state, 'host-b:s2').sourceId).toBe('plan:plan');
  });
});

describe('native artifact source Group', () => {
  it('draws the badge beside the title', async () => {
    await act(async () =>
      root.render(
        <NativeArtifactSourceGroup
          title="Ship the report"
          meta="2 files"
          badge={<span data-badge="status">Awaiting approval</span>}
        >
          {null}
        </NativeArtifactSourceGroup>,
      ),
    );
    expect(host.querySelector('[data-badge="status"]')?.textContent).toBe('Awaiting approval');
    expect(host.textContent).toContain('Ship the report');
  });
});
