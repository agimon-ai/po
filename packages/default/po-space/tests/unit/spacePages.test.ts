import { describe, expect, it } from 'vitest';

import {
  buildSpacePageTree,
  filterPageTree,
  nextCopyPath,
  nextUntitledPath,
  sanitizePageTitleToPath,
  subpageFolderForPage,
} from '../../src/extensions/(frontend)/_lib/spacePages';
import type { SpaceFile, SpaceFolder } from '../../src/types/space';

const file = (path: string): SpaceFile => ({
  path,
  name: path.split('/').pop() ?? path,
  size: 42,
  modifiedAt: 1,
});

const folder = (path: string): SpaceFolder => ({
  path,
  name: path.split('/').pop() ?? path,
  modifiedAt: 1,
});

describe('spacePages pure tree model', () => {
  it('merges Plan.md + Plan/ into one expandable page, keeps Plan/index.md as child, and preserves empty folders', () => {
    const files = [
      file('Plan.md'),
      file('plan/Goals.md'),
      file('plan/index.md'),
      file('workflow.md'),
      file('Budget.pdf'),
    ];
    const folders = [folder('plan'), folder('Empty Folder'), folder('Orphan')];

    const tree = buildSpacePageTree(files, folders);
    const plan = tree.find((node) => node.path === 'Plan.md');
    expect(plan).toBeDefined();
    expect(plan?.kind).toBe('page');
    expect(plan?.title).toBe('Plan');
    expect(plan?.folderPath).toBe('plan');
    expect(plan?.hasChildFolder).toBe(true);
    expect(plan?.canAddSubpage).toBe(true);
    expect(plan?.children.map((c) => c.path)).toEqual(['plan/Goals.md', 'plan/index.md']);

    // Empty and orphan folders stay visible
    expect(tree.some((node) => node.kind === 'folder' && node.path === 'Empty Folder')).toBe(true);
    expect(tree.some((node) => node.kind === 'folder' && node.path === 'Orphan')).toBe(true);

    // Root workflow.md disables + subpage
    const workflow = tree.find((node) => node.path === 'workflow.md');
    expect(workflow?.canAddSubpage).toBe(false);

    // Non-Markdown files remain accessible
    const pdf = tree.find((node) => node.path === 'Budget.pdf');
    expect(pdf?.kind).toBe('file');
  });

  it('resolves child folder case-insensitively (NFC) and avoids Untitled folder collisions', () => {
    const folders = [folder('Caf\u00e9'), folder('Untitled')];
    expect(subpageFolderForPage('Cafe\u0301.md', folders)).toBe('Caf\u00e9');

    // Untitled/ exists, so nextUntitledPath skips Untitled.md to avoid adopting Untitled/
    expect(nextUntitledPath([], ['Untitled'])).toBe('Untitled 2.md');
    expect(nextUntitledPath(['Untitled.md', 'Untitled 2.md'], [])).toBe('Untitled 3.md');
    expect(nextCopyPath('Plan.md', ['Plan.md', 'Plan (copy).md'], [])).toBe('Plan (copy 2).md');
  });

  it('filters pages while preserving ancestor chain and validates page title renames', () => {
    const tree = buildSpacePageTree([file('Plan.md'), file('Plan/Q4 Roadmap.md'), file('Notes.md')], [folder('Plan')]);
    const filtered = filterPageTree(tree, 'roadmap');
    expect(filtered.map((n) => n.path)).toEqual(['Plan.md']);
    expect(filtered[0]?.children.map((n) => n.path)).toEqual(['Plan/Q4 Roadmap.md']);

    expect(sanitizePageTitleToPath('  Weekly Sync  ', 'Plan')).toBe('Plan/Weekly Sync.md');
    expect(sanitizePageTitleToPath('bad/name', '')).toBeUndefined();
    expect(sanitizePageTitleToPath('..', '')).toBeUndefined();
  });
});
