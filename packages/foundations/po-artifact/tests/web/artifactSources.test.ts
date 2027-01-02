import { describe, expect, it } from 'vitest';

import {
  claimTemporaryArtifacts,
  groupArtifactSources,
  initialArtifactSource,
  isRecentArtifact,
  isTrackedSessionArtifact,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactSources';
import {
  linkedFiles,
  parseArtifactSnapshot,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactView';
import { parseArtifactSourceContribution } from '../../src/types/artifactSource';

const file = (path: string) => ({ path, name: path.split('/').at(-1)!, size: 1, modifiedAt: 0 });

describe('artifact sources', () => {
  it('keeps compaction history tracked but out of Recent without hiding similarly named files', () => {
    const history = [file('compaction/1/summary.md'), file('compaction/1/checkpoint-1.md')];
    const visible = [file('summary.md'), file('compaction-notes/checkpoint-1.md')];
    expect(history.every(isTrackedSessionArtifact)).toBe(true);
    expect([...history, file('temporary:scratch.md'), ...visible].filter(isRecentArtifact)).toEqual(visible);
  });
  it('groups by top-level folder, first claim wins, the rest is Other', () => {
    const { sections, other } = groupArtifactSources(
      [
        file('screenshots/a.png'),
        file('downloads/b.pdf'),
        file('screenshots.png'),
        file('notes.md'),
        file('shared/c.md'),
      ],
      [
        { key: 'browse', folders: ['screenshots', 'downloads', 'shared'] },
        { key: 'late', folders: ['shared'] },
      ],
    );
    expect(sections.map((section) => section.items.map((item) => item.path))).toEqual([
      ['screenshots/a.png', 'downloads/b.pdf', 'shared/c.md'],
      [],
    ]);
    expect(other.map((item) => item.path)).toEqual(['screenshots.png', 'notes.md']);
  });

  it('drops what a source omits instead of listing it under Other', () => {
    const { sections, other } = groupArtifactSources(
      [file('workflows/run/a.md'), { ...file('workflows/run/blank.md'), size: 0 }],
      [{ key: 'workflow', folders: ['workflows'], omit: (item) => item.size === 0 }],
    );
    expect(sections[0]!.items.map((item) => item.path)).toEqual(['workflows/run/a.md']);
    expect(other).toEqual([]);
  });

  it('claims by match only what no folder claims, first matching fill wins', () => {
    const isBoard = (path: string) => path.endsWith('.canvas.json');
    const { sections, other } = groupArtifactSources(
      [file('screenshots/a.canvas.json'), file('plans/map.canvas.json'), file('map.canvas.json'), file('notes.md')],
      [
        { key: 'browse', folders: ['screenshots'] },
        { key: 'canvas', folders: [], match: isBoard },
        { key: 'late', folders: [], match: isBoard },
      ],
    );
    expect(sections.map((section) => section.items.map((item) => item.path))).toEqual([
      ['screenshots/a.canvas.json'],
      ['plans/map.canvas.json', 'map.canvas.json'],
      [],
    ]);
    expect(other.map((item) => item.path)).toEqual(['notes.md']);
  });

  it('lists temporary files only for sources that opt in, by match, first opted-in wins, prefixed', () => {
    const isBoard = (path: string) => path.endsWith('.canvas.json');
    const claimed = claimTemporaryArtifacts(
      [file('canvas/map.canvas.json'), file('screenshots/a.png'), file('notes.md')],
      [
        { key: 'browse', folders: ['screenshots'] },
        { key: 'images', folders: [], match: (path) => path.endsWith('.png') },
        { key: 'canvas', folders: [], match: isBoard, temporary: true },
        { key: 'late', folders: [], match: isBoard, temporary: true },
      ],
    );
    expect(claimed.map((items) => items.map((item) => item.path))).toEqual([
      [],
      [],
      ['temporary:canvas/map.canvas.json'],
      [],
    ]);
    expect(claimed[2]![0]!.name).toBe('map.canvas.json');
  });
  it('opens Recent on first use, keeps a remembered section, and falls back to Recent when it is gone', () => {
    const keys = ['a', 'b', 'other'];
    expect(initialArtifactSource(undefined, keys)).toBeNull();
    expect(initialArtifactSource(null, keys)).toBeNull();
    expect(initialArtifactSource('a', keys)).toBe('a');
    expect(initialArtifactSource('gone', keys)).toBeNull();
  });

  it('rejects malformed fills', () => {
    const panel = () => null;
    const valid = { version: 1, label: 'Images', icon: panel, folders: ['generated-images'], panel };
    expect(parseArtifactSourceContribution(valid)).toBe(valid);
    const translated = { ...valid, translateLabel: (_t: (key: string, fallback: string) => string) => '图片' };
    expect(parseArtifactSourceContribution(translated)).toBe(translated);
    expect(parseArtifactSourceContribution({ ...valid, translateLabel: 'Images' })).toBeNull();
    expect(parseArtifactSourceContribution({ ...valid, icon: null })).toBeNull();
    expect(parseArtifactSourceContribution({ ...valid, folders: ['../etc'] })).toBeNull();
    expect(parseArtifactSourceContribution({ ...valid, folders: [] })).toBeNull();
    const matched = { ...valid, folders: [], match: () => true, action: panel };
    expect(parseArtifactSourceContribution(matched)).toBe(matched);
    expect(parseArtifactSourceContribution({ ...matched, match: 'canvas' })).toBeNull();
    expect(parseArtifactSourceContribution({ ...valid, action: 'New' })).toBeNull();
    const temporary = { ...matched, temporary: true };
    expect(parseArtifactSourceContribution(temporary)).toBe(temporary);
    expect(parseArtifactSourceContribution({ ...matched, temporary: 'yes' })).toBeNull();
    expect(parseArtifactSourceContribution({ ...valid, temporary: true })).toBeNull();
  });
});

describe('linked files', () => {
  const snapshot = {
    items: [file('s1/drafts/post.md'), file('s2/notes.md'), file('s3/a.md'), file('s4/b.md'), file('s9/stray.md')],
    linked: [
      { id: 's1', name: 'Blog Post (marketing)' },
      { id: 's2', name: 'Blog Post (marketing)', removedAt: '2026-01-01T00:00:00.000Z' },
      { id: 's3', name: 'Blog Post (marketing)' },
      { id: 's4', name: ' ../a/b ' },
      { id: 's5', name: '..' },
    ],
  };

  it('shows each child under its session name and reads it back by its session id', () => {
    const linked = linkedFiles(snapshot);
    // A file whose session the server did not name is not shown.
    expect(linked.items.map((item) => item.path)).toEqual([
      'Blog Post (marketing)/drafts/post.md',
      'Blog Post (marketing) (removed)/notes.md',
      'Blog Post (marketing) 2/a.md',
      '.. a b/b.md',
    ]);
    expect(linked.wirePath('Blog Post (marketing)/drafts/post.md')).toBe('s1/drafts/post.md');
    expect(linked.wirePath('Blog Post (marketing) 2/a.md')).toBe('s3/a.md');
    expect(linked.wirePath('s1/drafts/post.md')).toBeUndefined();
    expect(linkedFiles(snapshot, 'Linked/').wirePath('Linked/.. a b/b.md')).toBe('s4/b.md');
    expect(linkedFiles(undefined).items).toEqual([]);
  });

  it('keeps the named sessions of a linked listing and rejects a malformed one', () => {
    expect(parseArtifactSnapshot(snapshot)?.linked).toEqual(snapshot.linked);
    expect(parseArtifactSnapshot({ items: [] })?.linked).toBeUndefined();
    expect(parseArtifactSnapshot({ items: [], truncated: true })?.truncated).toBe(true);
    expect(parseArtifactSnapshot({ items: [], truncated: 'yes' })).toEqual({ items: [] });
    expect(parseArtifactSnapshot({ items: [], linked: [{ id: 's1' }] })).toBeNull();
    expect(parseArtifactSnapshot({ items: [], linked: [{ id: 's1', name: 'A', removedAt: 1 }] })).toBeNull();
  });
});
