import { parseAuthorCanvasTypeContribution } from '@agimon-ai/po-author/authorFacade';
import { describe, expect, it, vi } from 'vitest';

const panels = vi.hoisted(() => ({ web: () => null, native: () => null }));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/StoryPreviewPanel', () => ({
  StoryPreviewPanel: panels.web,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/StoryPreviewPanel.native', () => ({
  StoryPreviewPanel: panels.native,
}));

import { STORY_CANVAS_TYPE } from '../../src/constants/storyCanvas';
import nativeFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/StyleSystem.author.canvas-type.native';
import webFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/StyleSystem.author.canvas-type.web';

describe('story author.canvas-type fills', () => {
  it.each([
    ['web', webFill, panels.web],
    ['native', nativeFill, panels.native],
  ])('%s fill parses as an Author canvas type with the story panel', (_name, fill, panel) => {
    expect(fill.slot).toBe('author.canvas-type');
    expect(fill.id).toBe('style-system');
    const parsed = parseAuthorCanvasTypeContribution(fill.data);
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe(STORY_CANVAS_TYPE);
    expect(parsed?.tools).toEqual([]);
    expect(parsed?.panel).toBe(panel);
  });

  it.each([
    ['web', webFill],
    ['native', nativeFill],
  ])('%s fill matches story files only', (_name, fill) => {
    const parsed = parseAuthorCanvasTypeContribution(fill.data);
    expect(parsed?.match('src/Button.stories.tsx')).toBe(true);
    expect(parsed?.match('src/Button.STORIES.jsx')).toBe(true);
    expect(parsed?.match('src/Button.tsx')).toBe(false);
    expect(parsed?.match('src/Button.stories.mdx')).toBe(false);
  });
});
