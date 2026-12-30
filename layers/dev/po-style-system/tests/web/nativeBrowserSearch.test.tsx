/// <reference lib="dom" />
// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode, useEffect } from 'react';
import { expect, it, vi } from 'vitest';

interface Row {
  title: ReactNode;
  onPress?: () => void;
  selected?: boolean;
}
const capture = vi.hoisted(() => ({
  rows: [] as Row[],
  reveal: undefined as (() => void) | undefined,
  query: undefined as ((value: string) => void) | undefined,
  scan: undefined as (() => void) | undefined,
  catalog: vi.fn(),
  chrome: undefined as unknown,
  mounts: 0,
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}) },
}));
vi.mock('react-native', () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Pressable: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Button: ({
      children,
      onPress,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
    }) => {
      if (accessibilityLabel === 'Scan again') capture.scan = onPress;
      return createElement('div', null, children);
    },
    CheckIcon: Host,
    ChevronDownIcon: Host,
    Dot: Host,
    EmptyState: Host,
    Label: Host,
    PaletteIcon: Host,
    RefreshIcon: Host,
    LoadingState: Host,
    SectionLabel: Host,
    SegmentedControl: Host,
    Sheet: Host,
    SheetBody: Host,
    SheetContent: Host,
    SheetDescription: Host,
    SheetFooter: Host,
    SheetHeader: Host,
    SheetTitle: Host,
    SlidersIcon: Host,
    Spinner: Host,
    fontOf: () => '',
    Input: ({ onChangeText }: { onChangeText: (value: string) => void }) => {
      capture.query = onChangeText;
      return null;
    },
    ShowMore: ({ label, summary, onPress }: { label: string; summary?: string; onPress: () => void }) => {
      capture.reveal = onPress;
      return createElement('div', null, summary, label);
    },
    ListRow: (props: Row) => {
      capture.rows.push(props);
      return createElement('div', null, props.title);
    },
  };
});
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/previewApi.native', () => ({
  styleSystemCatalog: capture.catalog,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/StoryPreviewPanel.native', () => ({
  StoryPreviewPanel: (props: { chrome?: { statusEnd?: ReactNode } }) => {
    capture.chrome = props.chrome;
    useEffect(() => {
      capture.mounts += 1;
    }, []);
    return createElement('div', null, props.chrome?.statusEnd);
  },
}));

import {
  MATCH_PAGE_SIZE,
  StyleSystemBrowser,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/StyleSystemBrowser.native';
import {
  browserSelection,
  forgetBrowserSelection,
  initialBrowserSelection,
  rememberBrowserSelection,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/styleSystemBrowser';
import type { StyleSystemCatalogView } from '../../src/types/styleSystemCatalog';

const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): {
    render(children: ReactNode): void;
    unmount(): void;
  };
} = await import(domClient);

it('lands on a bounded component list, reveals every component, resets on search and preserves selection contracts', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  const catalog: StyleSystemCatalogView = {
    projects: [],
    diagnostics: [],
    truncated: false,
    components: Array.from({ length: 80 }, (_, index) => ({
      title: `Component ${index}`,
      storyPath: `packages/core/ui/Component${index}.stories.tsx`,
      tags: ['native'],
      shared: true,
      projectPath: 'apps/native',
      exports: [{ exportName: 'Other' }, { exportName: 'Playground' }],
    })),
  };
  const { props } = slotPropsFixture({ sessionId: 'native-search-test' });
  const change = async (callback: () => void) => {
    capture.rows = [];
    await act(async () => callback());
  };
  try {
    capture.rows = [];
    // With nothing chosen the phone lands straight on the searchable list, no extra tap.
    await act(async () => root.render(<StyleSystemBrowser {...props} initialCatalog={catalog} />));
    expect(MATCH_PAGE_SIZE).toBe(25);
    // Mount renders twice (the session selection effect), so count distinct rows.
    expect(new Set(capture.rows.map((row) => row.title)).size).toBe(25);
    expect(container.textContent).toContain('Showing 25 of 80 matches');
    await change(capture.reveal!);
    expect(capture.rows).toHaveLength(50);
    while (capture.rows.length < catalog.components.length) await change(capture.reveal!);
    expect(capture.rows).toHaveLength(80);
    expect(container.textContent).not.toContain('Show more');
    // A new search starts again from the first page, and these matches all fit on it.
    await change(() => capture.query!('component 7'));
    expect(capture.rows.length).toBeGreaterThan(1);
    expect(capture.rows.length).toBeLessThanOrEqual(MATCH_PAGE_SIZE);
    expect(container.textContent).not.toContain('Show more');
    await change(() => capture.query!('Component79.stories'));
    expect(capture.rows).toHaveLength(1);
    await change(capture.rows[0]!.onPress!);
    expect(browserSelection('native-search-test')).toMatchObject({
      storyPath: catalog.components[79]!.storyPath,
      appPath: 'apps/native',
      storyExport: 'Playground',
    });
    expect(container.textContent).not.toContain('Show more');
  } finally {
    await act(async () => root.unmount());
    forgetBrowserSelection('native-search-test');
  }
});

it('offers Scan again on the screen itself, outside the issues sheet', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const catalog: StyleSystemCatalogView = {
    projects: [],
    diagnostics: [],
    truncated: false,
    components: [],
  };
  capture.catalog.mockReset().mockResolvedValue({ ok: true, catalog });
  capture.scan = undefined;
  const { props } = slotPropsFixture({ sessionId: 'native-scan-test' });
  try {
    await act(async () => root.render(<StyleSystemBrowser {...props} initialCatalog={catalog} />));
    expect(capture.catalog).not.toHaveBeenCalled();
    await act(async () => capture.scan!());
    expect(capture.catalog).toHaveBeenCalledWith('native-scan-test', {
      refresh: true,
    });
  } finally {
    await act(async () => root.unmount());
    forgetBrowserSelection('native-scan-test');
  }
});

it('hands an open story to Author instead of marking it in the tab', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const catalog: StyleSystemCatalogView = {
    projects: [
      {
        appPath: 'apps/native',
        configPath: 'apps/native/style-system.config.yaml',
        preset: 'native-app',
        settings: {},
        provenance: { presets: ['native-app'] },
      },
    ],
    diagnostics: [],
    truncated: false,
    components: [
      {
        title: 'Button',
        storyPath: 'apps/native/Button.stories.tsx',
        projectPath: 'apps/native',
        tags: ['native'],
        shared: false,
        exports: [{ exportName: 'Playground' }],
      },
    ],
  };
  rememberBrowserSelection('native-author-test', {
    ...initialBrowserSelection(),
    storyPath: 'apps/native/Button.stories.tsx',
    appPath: 'apps/native',
    storyExport: 'Playground',
    theme: 'po-nord-dark',
  });
  const { props } = slotPropsFixture({ sessionId: 'native-author-test' });
  const chrome = () => capture.chrome as { footer?: unknown; theme: string; moreActions: { label: string }[] };
  try {
    await act(async () => root.render(<StyleSystemBrowser {...props} initialCatalog={catalog} />));
    // Without Author the panel keeps its own composer.
    expect(chrome().footer).toBeUndefined();
    // The theme is remembered with the selection, so reopening the tab keeps it.
    expect(chrome().theme).toBe('po-nord-dark');
    const action = { version: 1 as const, createTab: vi.fn() };
    const authorProps = {
      ...props,
      slotData: () => [{ pluginId: 'author', id: 'author', order: 0, data: action }],
    } as unknown as typeof props;
    await act(async () => root.render(<StyleSystemBrowser {...authorProps} initialCatalog={catalog} />));
    expect(chrome().footer).toBeDefined();
    expect(chrome().moreActions.map((entry) => entry.label)).toEqual(['Scan again']);
  } finally {
    await act(async () => root.unmount());
    forgetBrowserSelection('native-author-test');
  }
});

it('reports a failed Scan again beside the open preview without remounting it', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  const catalog: StyleSystemCatalogView = {
    projects: [
      {
        appPath: 'apps/native',
        configPath: 'apps/native/style-system.config.yaml',
        preset: 'native-app',
        settings: {},
        provenance: { presets: ['native-app'] },
      },
    ],
    diagnostics: [],
    truncated: false,
    components: [
      {
        title: 'Button',
        storyPath: 'apps/native/Button.stories.tsx',
        projectPath: 'apps/native',
        tags: ['native'],
        shared: false,
        exports: [{ exportName: 'Playground' }],
      },
    ],
  };
  rememberBrowserSelection('native-rescan-test', {
    ...initialBrowserSelection(),
    storyPath: 'apps/native/Button.stories.tsx',
    appPath: 'apps/native',
    storyExport: 'Playground',
  });
  capture.catalog
    .mockReset()
    .mockResolvedValue({ ok: false, error: "Couldn't scan for stories.", detail: 'ENOENT style-system.config.yaml' });
  capture.mounts = 0;
  const { props } = slotPropsFixture({ sessionId: 'native-rescan-test' });
  const chrome = () => capture.chrome as { moreActions: { label: string; onPress: () => void }[] };
  try {
    await act(async () => root.render(<StyleSystemBrowser {...props} initialCatalog={catalog} />));
    expect(capture.mounts).toBe(1);
    await act(async () =>
      chrome()
        .moreActions.find((entry) => entry.label === 'Scan again')!
        .onPress(),
    );
    expect(capture.catalog).toHaveBeenCalledWith('native-rescan-test', { refresh: true });
    expect(container.textContent).toContain("Couldn't scan for stories.");
    expect(container.textContent).toContain('Try again');
    expect(container.textContent).not.toContain('ENOENT');
    expect(capture.mounts).toBe(1);
  } finally {
    await act(async () => root.unmount());
    forgetBrowserSelection('native-rescan-test');
  }
});
