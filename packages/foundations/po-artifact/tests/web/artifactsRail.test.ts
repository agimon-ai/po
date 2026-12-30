import { ageLabel, DropdownMenuRadioItem, FileBrowser } from '@agimon-ai/po-web-components';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_ARTIFACT_BROWSE } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';
import { artifactStatus } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactView';
import type { ArtifactItem } from '../../src/types/artifacts';

// The element-tree assertion below inspects a view without mounting it.
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: (current: unknown) => ({ current }),
  useEffect: () => undefined,
}));
vi.mock('@agimon-ai/po-core/web', async (original) => {
  const core = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...core, useT: () => core.t };
});

const file = (path: string, modifiedAt: number): ArtifactItem => ({ path, name: path, size: 1, modifiedAt });

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

async function load(initial: Record<string, string> = {}) {
  vi.resetModules();
  const storage = memoryStorage(initial);
  vi.stubGlobal('localStorage', storage);
  const store = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore');
  return { ...store, storage };
}

afterEach(() => vi.unstubAllGlobals());

describe('new, edited and viewed', () => {
  it.each([
    ['untracked session', undefined, 50, 'viewed'],
    ['older than the baseline and never opened', { baseline: 100, seen: {} }, 50, 'viewed'],
    ['newer than the baseline and never opened', { baseline: 100, seen: {} }, 150, 'new'],
    ['opened at this version', { baseline: 100, seen: { a: 150 } }, 150, 'viewed'],
    ['changed since it was opened', { baseline: 100, seen: { a: 120 } }, 150, 'edited'],
    ['opened before the baseline, then changed', { baseline: 200, seen: { a: 120 } }, 150, 'edited'],
  ] as const)('%s', (_name, record, modifiedAt, status) => {
    expect(artifactStatus(file('a', modifiedAt), record)).toBe(status);
  });

  it('labels ages compactly', () => {
    const now = Date.UTC(2026, 9, 22, 9);
    expect([0, 5, 90, 60 * 30, 60 * 24 * 3].map((minutes) => ageLabel(now - minutes * 60000, now))).toEqual([
      'now',
      '5m',
      '1h',
      '1d',
      '3d',
    ]);
    expect(ageLabel(now - 30 * 86400000, now)).toMatch(/^Sep \d+$/u);
  });
});

describe('the seen record', () => {
  it('starts calm: files listed when the browser first sees a session count as seen', async () => {
    const { artifacts, artifactsChannel, artifactSeen, unviewedArtifactCount } = await load();
    artifactsChannel.apply('s1', { items: [file('old.md', 100), file('older.md', 50)] });
    expect(artifactSeen.store.state.s1).toEqual({ baseline: 100, seen: {} });
    expect(unviewedArtifactCount('s1')).toBe(0);
    // A batch Po makes afterwards reads New, whether or not the Artifacts face was ever open.
    artifactsChannel.apply('s1', { items: [file('a.png', 200), file('b.png', 210), file('old.md', 100)] });
    expect(unviewedArtifactCount('s1')).toBe(2);
    expect(artifacts.select(artifacts.store.state, 's1').loaded).toBe(true);
  });

  it('does not seed from a failed listing', async () => {
    const { artifactsChannel, artifactSeen } = await load();
    artifactsChannel.apply('s1', { items: [], errorState: 'failed' });
    expect(artifactSeen.store.state.s1).toBeUndefined();
  });

  it('marks one file viewed, then edited when it changes, and all viewed at once', async () => {
    const {
      artifactsChannel,
      artifactSeen,
      markArtifactViewed,
      markAllArtifactsViewed,
      unviewedArtifactCount,
      storage,
    } = await load();
    artifactsChannel.apply('s1', { items: [] });
    artifactsChannel.apply('s1', { items: [file('a.md', 10), file('b.md', 20)] });
    expect(unviewedArtifactCount('s1')).toBe(2);
    markArtifactViewed('s1', file('a.md', 10));
    expect(unviewedArtifactCount('s1')).toBe(1);
    artifactsChannel.apply('s1', { items: [file('a.md', 30), file('b.md', 20)] });
    expect(artifactStatus(file('a.md', 30), artifactSeen.store.state.s1)).toBe('edited');
    markAllArtifactsViewed('s1', [file('a.md', 30), file('b.md', 20)]);
    expect(unviewedArtifactCount('s1')).toBe(0);
    expect(JSON.parse(storage.values.get('po.artifacts.seen.v1')!)).toEqual({ s1: { baseline: 30, seen: {} } });
  });

  it('ignores a view before the session list arrives and survives corrupt storage', async () => {
    const { artifactSeen, markArtifactViewed } = await load({ 'po.artifacts.seen.v1': 'not json' });
    expect(artifactSeen.store.state).toEqual({});
    markArtifactViewed('s1', file('a.md', 10));
    expect(artifactSeen.store.state.s1).toBeUndefined();
  });
});

describe('where the person left the face', () => {
  it('saves filters, sort and open folders per session but not the search text', async () => {
    const { artifactBrowse, updateArtifactBrowse, storage } = await load();
    updateArtifactBrowse('s1', (state) => ({
      ...state,
      query: 'plan',
      searchOpen: true,
      sort: 'name',
      direction: 'asc',
      expanded: ['docs'],
      filters: { ...state.filters, status: 'new' },
    }));
    expect(artifactBrowse.store.state.s1).toMatchObject({ query: 'plan', searchOpen: true });
    const reloaded = await load(Object.fromEntries(storage.values));
    expect(reloaded.artifactBrowse.store.state.s1).toMatchObject({
      query: '',
      searchOpen: false,
      sort: 'name',
      direction: 'asc',
      expanded: ['docs'],
      filters: { status: 'new', type: 'any', modified: 'any', location: 'artifacts' },
    });
  });

  it('drops unknown values and forgets the stalest of more than fifty sessions', async () => {
    const { artifactBrowse, updateArtifactBrowse } = await load({
      'po.artifacts.browse.v1': JSON.stringify({ old: { sort: 'bogus', filters: { status: 'nope' }, expanded: [1] } }),
    });
    expect(artifactBrowse.store.state.old).toMatchObject({
      sort: 'modified',
      filters: { status: 'all' },
      expanded: [],
    });
    for (let index = 0; index < 50; index += 1) updateArtifactBrowse(`s${index}`, (state) => state);
    expect(Object.keys(artifactBrowse.store.state)).toHaveLength(50);
    expect(artifactBrowse.store.state.old).toBeUndefined();
  });
});

describe('filter counts', () => {
  type Node = ReactElement<{ value?: string; children?: ReactNode; 'data-slot'?: string }>;
  const nodes = (node: ReactNode): Node[] => {
    if (Array.isArray(node)) return node.flatMap(nodes);
    if (!isValidElement<Node['props']>(node)) return [];
    return [node, ...nodes(node.props.children)];
  };

  it('shows how many files each option keeps, given the other filters', () => {
    const now = Date.UTC(2026, 9, 22, 9);
    const items = [file('a.md', now), file('b.png', now), file('old.md', now - 40 * 86400000)];
    const view = FileBrowser({
      label: 'Artifacts',
      emptyDescription: 'Nothing yet.',
      items,
      now,
      statusOf: (item) => (item.path === 'a.md' ? 'new' : 'viewed'),
      layout: 'tree',
      onLayoutChange: vi.fn(),
      query: '',
      onQueryChange: vi.fn(),
      searchOpen: false,
      onSearchOpenChange: vi.fn(),
      filters: { ...DEFAULT_ARTIFACT_BROWSE.filters, type: 'Markdown' },
      onFiltersChange: vi.fn(),
      sort: 'modified',
      direction: 'desc',
      onSortChange: vi.fn(),
      expanded: new Set(),
      onToggleFolder: vi.fn(),
      onOpen: vi.fn(),
    });
    const count = (value: string) =>
      nodes(
        nodes(view).find((node) => node.type === DropdownMenuRadioItem && node.props.value === value)?.props.children,
      )[0]?.props.children;
    // Status counts keep the Markdown type: a.md is new, old.md is viewed.
    expect([count('all'), count('new'), count('viewed'), count('edited')]).toEqual([2, 1, 1, 0]);
    // Type counts ignore the type in use but keep everything else.
    expect([count('any'), count('Markdown'), count('Image'), count('Code')]).toEqual([3, 2, 1, 0]);
    expect([count('today'), count('30days')]).toEqual([1, 1]);
  });
});
