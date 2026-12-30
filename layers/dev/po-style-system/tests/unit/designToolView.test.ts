import { describe, expect, it } from 'vitest';

import { designToolView } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/designToolView';

const artifact = { id: 'r1', label: 'Ios/Activity · Dark', componentName: 'Ios/Activity', appPath: '/a' };

describe('designToolView', () => {
  it('pairs screenshots with their saved renders and summarizes the story', () => {
    const view = designToolView(
      { componentName: 'Ios/Activity', storyName: 'Dark', darkMode: true },
      {
        content: [
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'image', data: 'BBBB', mimeType: 'image/png' },
        ],
        details: { member: 'componentVisual', artifacts: [artifact], warnings: ['No disk'] },
      },
    );
    expect(view).toMatchObject({
      member: 'componentVisual',
      summary: 'Ios/Activity · Dark · dark',
      warnings: ['No disk'],
    });
    expect(view.tiles).toEqual([
      { id: 'r1', label: artifact.label, src: 'data:image/png;base64,AAAA', artifact },
      { id: 'picture-1', label: 'Ios/Activity · Dark · dark', src: 'data:image/png;base64,BBBB' },
    ]);
  });

  it('shows text results and tolerates a missing result', () => {
    expect(
      designToolView({ appPath: 'app' }, { content: [{ type: 'text', text: 'a\nb' }], details: { member: 'themes' } }),
    ).toMatchObject({ member: 'themes', summary: 'app', lines: ['a', 'b'], tiles: [] });
    expect(designToolView({}, null)).toMatchObject({ member: 'call', lines: [], tiles: [] });
  });
});

it('translates generated theme chrome but preserves story names and result data', () => {
  const args = { componentName: 'User/Dark', storyName: 'Dark', darkMode: true };
  const result = {
    content: [{ type: 'text' as const, text: 'raw result' }],
    details: { member: 'componentVisual', warnings: ['provider warning'] },
  };
  expect(designToolView(args, result).summary).toBe('User/Dark · Dark · dark');
  const view = designToolView(args, result, (key, fallback) => (key === 'styleSystem.tool.dark' ? '深色' : fallback));
  expect(view.summary).toBe('User/Dark · Dark · 深色');
  expect(view.lines).toEqual(['raw result']);
  expect(view.warnings).toEqual(['provider warning']);
});
