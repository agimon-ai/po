import { describe, expect, it } from 'vitest';

import {
  ageLabel,
  fileAssetPath,
  fileKind,
  filePreviewMode,
  fileTree,
  filterFiles,
  isFileLayout,
  modifiedLabel,
  newestFiles,
  sizeLabel,
  sortFiles,
  type FileItem,
} from '../../src/lib/files';

const file = (path: string, size = 1, modifiedAt = 1): FileItem => ({
  path,
  name: path.split('/').at(-1)!,
  size,
  modifiedAt,
});

describe('file preview paths', () => {
  it('resolves Markdown assets beside the document and permits parents within the folder', () => {
    expect(fileAssetPath('reports/brief.md', './figure.png')).toBe('reports/figure.png');
    expect(fileAssetPath('reports/brief.md', '../assets/figure.png')).toBe('assets/figure.png');
  });

  it.each([
    '../../private.png',
    '/private.png',
    'https://example.com/image.png',
    'file:///private.png',
    'C:\\private.png',
    '',
  ])('rejects image path %s outside the folder', (path) => {
    expect(() => fileAssetPath('reports/brief.md', path)).toThrow();
  });

  it.each([
    ['brief.md', 'markdown'],
    ['proposal.html', 'html'],
    ['figure.png', 'media'],
    ['report.pdf', 'media'],
    ['clip.mp4', 'media'],
    ['clip.M4V', 'media'],
    ['script.ts', 'code'],
    ['notes.txt', 'text'],
  ])('chooses %s preview as %s', (path, mode) => {
    expect(filePreviewMode(path)).toBe(mode);
  });
});

describe('pure file browser model', () => {
  it('validates only the supported layouts', () => {
    for (const layout of ['tree', 'list', 'grid']) expect(isFileLayout(layout)).toBe(true);
    for (const layout of [null, undefined, {}, 'Tree', '']) expect(isFileLayout(layout)).toBe(false);
  });

  it.each([
    ['notes/BRIEF.MD', 'Markdown'],
    ['brief.markdown', 'Markdown'],
    ['images/shot.PNG', 'Image'],
    ['image.svg', 'Image'],
    ['src/main.tsx', 'Code'],
    ['page.html', 'Web page'],
    ['report.HTM', 'Web page'],
    ['script.py', 'Code'],
    ['data.JSON', 'Data'],
    ['table.csv', 'Data'],
    ['config.yaml', 'Data'],
    ['report.pdf', 'Document'],
    ['notes.txt', 'Document'],
    ['slides.pptx', 'Document'],
    ['archive.zip', 'Other'],
    ['README', 'Other'],
    ['clip.mp4', 'Other'],
    ['folder.md/no-extension', 'Other'],
  ])('classifies %s as %s', (path, kind) => {
    expect(fileKind(path)).toBe(kind);
  });

  it('combines full-path case-insensitive search and type without changing the inventory', () => {
    const inventory = Object.freeze([file('Research/brief.MD'), file('research/chart.png'), file('other/brief.md')]);
    expect(filterFiles(inventory, { query: ' RESEARCH/ ', type: 'Markdown' }, 10)).toEqual([inventory[0]]);
    expect(filterFiles(inventory, { query: 'missing' }, 10)).toEqual([]);
    expect(filterFiles(inventory, { type: 'any', modified: 'any' }, 10)).toEqual(inventory);
    expect(inventory).toHaveLength(3);
  });

  it('uses a fixed now, local today boundary and inclusive rolling windows, excluding future timestamps', () => {
    const now = new Date(2026, 5, 15, 12).getTime();
    const midnight = new Date(2026, 5, 15).getTime();
    const day = 86400000;
    const inventory = [
      file('future', 1, now + 1),
      file('now', 1, now),
      file('midnight', 1, midnight),
      file('yesterday', 1, midnight - 1),
      file('week', 1, now - 7 * day),
      file('before-week', 1, now - 7 * day - 1),
      file('month', 1, now - 30 * day),
      file('old', 1, now - 30 * day - 1),
    ];
    const paths = (modified: 'any' | 'today' | '7days' | '30days') =>
      filterFiles(inventory, { modified }, now).map((item) => item.path);
    expect(paths('today')).toEqual(['now', 'midnight']);
    expect(paths('7days')).toEqual(['now', 'midnight', 'yesterday', 'week']);
    expect(paths('30days')).toEqual(['now', 'midnight', 'yesterday', 'week', 'before-week', 'month']);
    expect(paths('any')).toHaveLength(8);
  });

  it('sorts every key in both directions with ascending full-path ties and no mutation', () => {
    const inventory = Object.freeze([file('z/same.md', 10, 20), file('a/same.md', 10, 20), file('beta.md', 5, 30)]);
    const paths = (key: 'name' | 'size' | 'modified', direction: 'asc' | 'desc') =>
      sortFiles(inventory, key, direction).map((item) => item.path);
    expect(paths('name', 'asc')).toEqual(['beta.md', 'a/same.md', 'z/same.md']);
    expect(paths('name', 'desc')).toEqual(['a/same.md', 'z/same.md', 'beta.md']);
    expect(paths('size', 'asc')).toEqual(['beta.md', 'a/same.md', 'z/same.md']);
    expect(paths('size', 'desc')).toEqual(['a/same.md', 'z/same.md', 'beta.md']);
    expect(paths('modified', 'asc')).toEqual(['a/same.md', 'z/same.md', 'beta.md']);
    expect(paths('modified', 'desc')).toEqual(['beta.md', 'a/same.md', 'z/same.md']);
    expect(inventory[0]?.path).toBe('z/same.md');
  });

  it('derives directories first, compacts chains, counts descendants and preserves sorted sibling files', () => {
    const inventory = [
      file('root.md'),
      file('z/deep/b.md'),
      file('z/deep/a.md'),
      file('a/one/x.md'),
      file('a/two/y.md'),
    ];
    expect(fileTree(inventory, () => true)).toEqual([
      { kind: 'dir', path: 'a', name: 'a', depth: 0, open: true, count: 2 },
      { kind: 'dir', path: 'a/one', name: 'one', depth: 1, open: true, count: 1 },
      { kind: 'file', item: inventory[3], depth: 2 },
      { kind: 'dir', path: 'a/two', name: 'two', depth: 1, open: true, count: 1 },
      { kind: 'file', item: inventory[4], depth: 2 },
      { kind: 'dir', path: 'z/deep', name: 'z/deep', depth: 0, open: true, count: 2 },
      { kind: 'file', item: inventory[1], depth: 1 },
      { kind: 'file', item: inventory[2], depth: 1 },
      { kind: 'file', item: inventory[0], depth: 0 },
    ]);
    expect(fileTree(inventory, () => false)).toEqual([
      { kind: 'dir', path: 'a', name: 'a', depth: 0, open: false, count: 2 },
      { kind: 'dir', path: 'z/deep', name: 'z/deep', depth: 0, open: false, count: 2 },
      { kind: 'file', item: inventory[0], depth: 0 },
    ]);
    expect(fileTree([], () => true)).toEqual([]);
    expect(fileTree(filterFiles(inventory, { query: 'a/one' }, 1), () => true)).toEqual([
      { kind: 'dir', path: 'a/one', name: 'a/one', depth: 0, open: true, count: 1 },
      { kind: 'file', item: inventory[3], depth: 1 },
    ]);
  });

  it('does not compact across a directory that contains files', () => {
    const inventory = [file('a/root.md'), file('a/b/leaf.md')];
    expect(fileTree(inventory, () => true).map((row) => (row.kind === 'dir' ? row.name : row.item.path))).toEqual([
      'a',
      'b',
      'a/b/leaf.md',
      'a/root.md',
    ]);
  });

  it('keeps the newest files and formats sizes and ages at their boundaries', () => {
    expect(newestFiles([file('a', 1, 1), file('b', 1, 3), file('c', 1, 2)]).map((item) => item.path)).toEqual([
      'b',
      'c',
      'a',
    ]);
    expect([0, 1023, 1024, 1025, 1048575, 1048576, 1572864].map(sizeLabel)).toEqual([
      '0 B',
      '1023 B',
      '1 KB',
      '2 KB',
      '1024 KB',
      '1.0 MB',
      '1.5 MB',
    ]);
    const now = Date.UTC(2026, 9, 22, 9);
    expect([0, 5, 90, 60 * 30, 60 * 24 * 3].map((minutes) => ageLabel(now - minutes * 60000, now))).toEqual([
      'now',
      '5m',
      '1h',
      '1d',
      '3d',
    ]);
    expect(ageLabel(now - 30 * 86400000, now)).toMatch(/^Sep \d+$/u);
    expect(modifiedLabel(now, now)).toBe('Modified today');
    expect(modifiedLabel(now - 30 * 86400000, now)).toMatch(/^Modified Sep \d+$/u);
  });
});
