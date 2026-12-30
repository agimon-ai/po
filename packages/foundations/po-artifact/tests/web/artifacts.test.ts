import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openArtifact } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsPanel';
import {
  artifactLayout,
  artifacts,
  artifactsChannel,
  readArtifactLayout,
  setArtifactLayout,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';
import {
  artifactTabId,
  parseArtifactReference,
  parseArtifactSnapshot,
  sortedArtifacts,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactView';
import artifactLinks from '../../src/extensions/workspaces/sessions/(frontend)/file-links/artifacts.web';
import { MAX_CONTENT_BYTES } from '../../src/schemas/fileLimits';
import type { ArtifactItem } from '../../src/types/artifacts';

const items: ArtifactItem[] = [
  { path: 'old.md', name: 'old.md', size: 100, modifiedAt: 1 },
  { path: 'research/brief.md', name: 'brief.md', size: 500, modifiedAt: 3 },
  { path: 'brief.md', name: 'brief.md', size: 200, modifiedAt: 3 },
  { path: 'latest.md', name: 'latest.md', size: 300, modifiedAt: 4 },
];

beforeEach(() => artifacts.reset());

describe('artifact identity and metadata', () => {
  it('opens artifact references in the session artifact viewer without Author mode', () => {
    for (const path of ['preview.png', 'reports/brief.md', 'clip.mp4', 'a file.pdf']) {
      const tab = artifactLinks.resolve('s1', `artifact:${path}`);
      expect(tab?.id).toBe(artifactTabId('s1', path));
      expect(tab?.label).toBe(path.split('/').at(-1));
      expect(artifactLinks.resolve('s2', `artifact:${path}`)?.id).not.toBe(tab?.id);
    }
    expect(artifactLinks.resolve(null, 'artifact:preview.png')).toBeUndefined();
    expect(artifactLinks.resolve('s1', 'artifact:')).toBeUndefined();
    expect(artifactLinks.resolve('s1', 'src/preview.png')).toBeUndefined();
    expect(artifactLinks.resolve('s1', ' artifact:preview.png ')?.id).toBe(artifactTabId('s1', 'preview.png'));
  });

  it('prefers the Author canvas tab for a chat artifact link and keeps the generic preview as fallback', () => {
    const path = 'canvas/plugins-map.canvas.json';
    const board = { id: 'author-test-board', label: 'Plugins map', panel: () => null } satisfies TransientTab;
    const author = {
      version: 1,
      createTab: vi.fn(),
      createCanvasTab: vi.fn(({ path: reference }: { path: string }) =>
        reference === `artifact:${path}` ? board : undefined,
      ),
    };
    const slotData: WebPluginSlotProps['slotData'] = (slot) => {
      const data = slot.parse?.(author) ?? null;
      return data === null ? [] : [{ pluginId: 'author', id: 'author', order: 0, data }];
    };
    for (const link of [artifactLinks.resolve, artifactLinks.openPath!]) {
      expect(link('s1', `artifact:${path}`, slotData)).toBe(board);
      expect(link('s1', `artifact:${path}`)?.id).toBe(artifactTabId('s1', path));
    }
    expect(author.createCanvasTab).toHaveBeenCalledWith({ sessionId: 's1', path: `artifact:${path}` }, slotData);
    expect(artifactLinks.resolve('s1', 'artifact:config.json', slotData)?.id).toBe(artifactTabId('s1', 'config.json'));
  });

  it('prefers the Author canvas tab for temporary: canvas links and absolute paths in temporaryRoot', () => {
    const board = { id: 'author-temp-board', label: 'Plan map', panel: () => null } satisfies TransientTab;
    const author = {
      version: 1,
      createTab: vi.fn(),
      createCanvasTab: vi.fn(({ path: reference }: { path: string }) =>
        reference === 'temporary:maps/plan.canvas.json' ? board : undefined,
      ),
    };
    const slotData: WebPluginSlotProps['slotData'] = (slot) => {
      const data = slot.parse?.(author) ?? null;
      return data === null ? [] : [{ pluginId: 'author', id: 'author', order: 0, data }];
    };
    artifactsChannel.apply('s1', { items: [], temporaryRoot: '/tmp/po-test/s1' });
    for (const link of [artifactLinks.resolve, artifactLinks.openPath!]) {
      expect(link('s1', 'temporary:maps/plan.canvas.json', slotData)).toBe(board);
      expect(link('s1', 'temporary:maps/plan.canvas.json')?.id).toBe(
        `temporary:${artifactTabId('s1', 'maps/plan.canvas.json')}`,
      );
    }
    expect(artifactLinks.resolve('s1', '/tmp/po-test/s1/maps/plan.canvas.json', slotData)).toBe(board);
    expect(author.createCanvasTab).toHaveBeenCalledWith(
      { sessionId: 's1', path: 'temporary:maps/plan.canvas.json' },
      slotData,
    );
    expect(artifactLinks.resolve('s1', 'temporary:notes.md', slotData)?.id).toBe(
      `temporary:${artifactTabId('s1', 'notes.md')}`,
    );
  });

  it('opens non-folder artifact links in Author when installed and falls back when Author refuses a kind', () => {
    const authored = { id: 'author-tab', label: 'report.html', panel: () => null } satisfies TransientTab;
    const author = {
      version: 1,
      createTab: vi.fn(({ path }: { path: string }) => {
        if (path.endsWith('.pdf')) throw new Error('unsupported');
        return authored;
      }),
      createCanvasTab: vi.fn(() => undefined),
    };
    const slotData: WebPluginSlotProps['slotData'] = (slot) => {
      const data = slot.parse?.(author) ?? null;
      return data === null ? [] : [{ pluginId: 'author', id: 'author', order: 0, data }];
    };
    artifactsChannel.apply('s1', {
      items: [
        { path: 'approvals/x/report.html', name: 'report.html', size: 1, modifiedAt: 1 },
        { path: 'approvals/x/shot.png', name: 'shot.png', size: 1, modifiedAt: 1 },
      ],
    });
    for (const link of [artifactLinks.resolve, artifactLinks.openPath!]) {
      expect(link('s1', 'artifact:approvals/x/report.html', slotData)).toBe(authored);
      expect(link('s1', 'artifact:approvals/x/shot.png', slotData)).toBe(authored);
      expect(link('s1', 'artifact:a file.pdf', slotData)?.id).toBe(artifactTabId('s1', 'a file.pdf'));
      expect(link('s1', 'artifact:approvals/x/', slotData)?.id).toBe(artifactTabId('s1', 'approvals/x/'));
      expect(link('s1', 'artifact:approvals/x', slotData)?.id).toBe(artifactTabId('s1', 'approvals/x'));
    }
    expect(author.createTab).toHaveBeenCalledWith({ sessionId: 's1', path: 'artifact:approvals/x/report.html' });
    expect(author.createTab).not.toHaveBeenCalledWith(expect.objectContaining({ path: 'artifact:approvals/x/' }));
  });

  it('offers the newest matching artifacts for an @ mention, at most five', () => {
    const many = Array.from({ length: 8 }, (_, index) => ({
      path: `notes/n${String(index)}.md`,
      name: `n${String(index)}.md`,
      size: 1,
      modifiedAt: 100 - index,
    }));
    artifactsChannel.apply('s1', { items: [...items, ...many] });
    expect(artifactLinks.mentions?.('s1', 'BRIEF')).toEqual([
      { path: 'artifact:research/brief.md', detail: 'Artifact' },
      { path: 'artifact:brief.md', detail: 'Artifact' },
    ]);
    expect(artifactLinks.mentions?.('s1', 'artifact:notes/')).toHaveLength(5);
    expect(artifactLinks.mentions?.('s2', '')).toEqual([]);
    // Every offered reference opens through this same source.
    expect(artifactLinks.resolve('s1', 'artifact:brief.md')?.id).toBe(artifactTabId('s1', 'brief.md'));
  });
  it('leaves space references, including the older shelf form, to po-space', () => {
    expect(parseArtifactReference('artifact:plans/a.md')).toEqual({ scope: 'artifacts', path: 'plans/a.md' });
    expect(parseArtifactReference('artifact:host/plans/a.md')).toBeUndefined();
    expect(parseArtifactReference('space:personal/plans/a.md')).toBeUndefined();
    expect(parseArtifactReference('plans/a.md')).toBeUndefined();
    expect(artifactLinks.resolve('s1', 'artifact:host/brief.md')).toBeUndefined();
    expect(parseArtifactSnapshot({ items: [], spaces: [{ id: 'personal' }] })).toBeNull();
    expect(parseArtifactSnapshot({ items: [], spaces: [{ id: 'personal', label: 'Personal' }] })).toEqual({
      items: [],
      spaces: [{ id: 'personal', label: 'Personal' }],
    });
  });
  it('sorts newest first with a deterministic relative-path tie and does not mutate inputs', () => {
    expect(sortedArtifacts(items).map((item) => item.path)).toEqual([
      'latest.md',
      'brief.md',
      'research/brief.md',
      'old.md',
    ]);
    expect(items[0]?.path).toBe('old.md');
    expect(artifactTabId('s1', 'brief.md')).not.toBe(artifactTabId('s1', 'research/brief.md'));
    expect(artifactTabId('s1', 'brief.md')).not.toBe(artifactTabId('s2', 'brief.md'));
    expect(artifactTabId('a-b', 'c.md')).not.toBe(artifactTabId('a', 'b-c.md'));
  });

  it('keeps session channel state isolated, reports empty as loaded, and drops it on removal', () => {
    artifactsChannel.apply('s1', artifactsChannel.parse({ items })!);
    artifactsChannel.apply('s2', artifactsChannel.parse({ items: [] })!);
    expect(artifacts.select(artifacts.store.state, 's1').items).toHaveLength(4);
    expect(artifacts.select(artifacts.store.state, 's2')).toEqual({ items: [], loaded: true });
    expect(artifacts.select(artifacts.store.state, null)).toEqual({ items: [], loaded: false });
    artifactsChannel.drop('s1');
    expect(artifacts.store.state.s1).toBeUndefined();
  });

  it.each([
    null,
    { items: 'no' },
    { items: [{ ...items[0], size: Number.NaN }] },
    { items: [{ ...items[0], modifiedAt: -1 }] },
    { items: [{ ...items[0], path: '../other.md' }] },
    { items: [{ ...items[0], path: '/private.md' }] },
    { items: [], error: 1 },
  ])('rejects malformed channel data: %j', (payload) => {
    expect(parseArtifactSnapshot(payload)).toBeNull();
  });

  it('keeps only the fact that the folder read failed, never its path text', () => {
    const parsed = parseArtifactSnapshot({ items: [], error: '/Users/x/secret: EACCES' });
    expect(parsed).toEqual({ items: [], errorState: 'failed' });
    expect(JSON.stringify(parsed)).not.toContain('/Users/x');
  });
});

describe('opening an artifact', () => {
  const open = (authorInstalled: boolean, path = 'shots/a.png', size = 100) => {
    artifactsChannel.apply('s1', { items: [{ path, name: path.split('/').at(-1)!, size, modifiedAt: 1 }] });
    const opened: TransientTab[] = [];
    const createTab = ({ path }: { path: string }) => ({ id: `author:${path}`, label: path, panel: () => null });
    const props = {
      sessionId: 's1',
      activeModes: [],
      openTransientTab: (tab: TransientTab) => opened.push(tab),
      slotData: () =>
        authorInstalled ? [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }] : [],
    } as unknown as WebPluginSlotProps;
    openArtifact(props, path);
    return opened.map(({ id }) => id);
  };

  it('opens the Author canvas when its slot is present regardless of active modes', () => {
    expect(open(true)).toEqual(['author:artifact:shots/a.png']);
    expect(open(false)).toEqual([artifactTabId('s1', 'shots/a.png')]);
  });

  it.each(['mp4', 'mov', 'webm', 'M4V'])('opens large %s videos in Author when installed', (extension) => {
    const path = `render/clip.${extension}`;
    expect(open(true, path, MAX_CONTENT_BYTES)).toEqual([`author:artifact:${path}`]);
    expect(open(true, path, MAX_CONTENT_BYTES + 1)).toEqual([`author:artifact:${path}`]);
    expect(open(false, path, MAX_CONTENT_BYTES + 1)).toEqual([artifactTabId('s1', path)]);
  });

  it('preserves Author routing for non-video artifacts', () => {
    expect(open(true, 'report.csv', MAX_CONTENT_BYTES + 1)).toEqual(['author:artifact:report.csv']);
  });
});

describe('artifact layout preference', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    artifactLayout.reset();
  });

  it.each([null, '', 'Tree', 'columns', '"grid"'])('defaults stored preference %j to Tree', (value) => {
    const getItem = vi.fn(() => value);
    vi.stubGlobal('localStorage', { getItem });
    expect(readArtifactLayout()).toBe('tree');
    expect(getItem).toHaveBeenCalledExactlyOnceWith('po.artifacts.layout.v1');
  });

  it.each(['tree', 'list', 'grid'] as const)('reads valid stored preference %s', (layout) => {
    vi.stubGlobal('localStorage', { getItem: () => layout });
    expect(readArtifactLayout()).toBe(layout);
  });

  it('defaults to Tree when storage is absent or blocked', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(readArtifactLayout()).toBe('tree');
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('Storage blocked');
      },
    });
    expect(readArtifactLayout()).toBe('tree');
  });

  it('persists layout changes', () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem });
    setArtifactLayout('grid');
    expect(artifactLayout.store.state).toBe('grid');
    expect(setItem).toHaveBeenCalledExactlyOnceWith('po.artifacts.layout.v1', 'grid');
  });

  it('keeps the in-memory layout when persistence throws', () => {
    vi.stubGlobal('localStorage', {
      setItem: () => {
        throw new Error('Storage full');
      },
    });
    expect(() => setArtifactLayout('grid')).not.toThrow();
    expect(artifactLayout.store.state).toBe('grid');
  });
});
