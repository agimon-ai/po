import { describe, expect, it } from 'vitest';

import {
  dropReferenceFrom,
  rankSuggestions,
  storyRefFrom,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasAddSuggestions';
import { viewportPoint } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardEdits';

describe('dropReferenceFrom', () => {
  it('takes a reference only from this session and only one a card can point at', () => {
    const payload = (value: unknown) => JSON.stringify(value);
    expect(dropReferenceFrom(payload({ sessionId: 's1', reference: 'artifact:a.png' }), 's1')).toBe('artifact:a.png');
    expect(dropReferenceFrom(payload({ sessionId: 's2', reference: 'artifact:a.png' }), 's1')).toBeUndefined();
    expect(dropReferenceFrom(payload({ sessionId: 's1', reference: 'temporary:a.png' }), 's1')).toBe('temporary:a.png');
    expect(dropReferenceFrom(payload({ sessionId: 's1', reference: 'workspace:a.png' }), 's1')).toBeUndefined();
    expect(dropReferenceFrom(payload({ sessionId: 's1', reference: 'temporary:../escape.png' }), 's1')).toBeUndefined();
    expect(dropReferenceFrom(payload({ sessionId: 's1', reference: 7 }), 's1')).toBeUndefined();
    expect(dropReferenceFrom(payload(null), 's1')).toBeUndefined();
    expect(dropReferenceFrom('not json', 's1')).toBeUndefined();
  });
});
const artifacts = ['artifact:shots/checkout.png', 'artifact:notes/checkout.md', 'artifact:clips/intro.mp4'];
const files = ['docs/checkout.md', 'apps/shop/src/Checkout.stories.tsx', 'shots/home.png'];

describe('rankSuggestions', () => {
  it('lists artifacts before workspace files and filters case-insensitively', () => {
    expect(rankSuggestions('artifact', 'CHECK', artifacts, files)).toEqual([
      { path: 'artifact:shots/checkout.png', source: 'artifact' },
      { path: 'artifact:notes/checkout.md', source: 'artifact' },
      { path: 'docs/checkout.md', source: 'workspace' },
      { path: 'apps/shop/src/Checkout.stories.tsx', source: 'workspace' },
    ]);
  });

  it('keeps media for frames and story files for stories', () => {
    expect(rankSuggestions('frame', '', artifacts, files).map((entry) => entry.path)).toEqual([
      'artifact:shots/checkout.png',
      'artifact:clips/intro.mp4',
      'shots/home.png',
    ]);
    expect(rankSuggestions('story', '', artifacts, files)).toEqual([
      { path: 'apps/shop/src/Checkout.stories.tsx', source: 'workspace' },
    ]);
  });

  it('caps each source and drops duplicates', () => {
    const many = Array.from({ length: 20 }, (_, index) => `artifact:a${index}.md`);
    const ranked = rankSuggestions('artifact', '', [...many, many[0]!], [...files, files[0]!]);
    expect(ranked.filter((entry) => entry.source === 'artifact')).toHaveLength(8);
    expect(ranked.filter((entry) => entry.source === 'workspace')).toHaveLength(3);
  });

  it('includes temporary files ahead of artifacts for non-story cards and excludes them from stories', () => {
    const temporary = ['temporary:shots/checkout.png', 'temporary:notes.md'];
    expect(rankSuggestions('artifact', '', artifacts, files, temporary).slice(0, 2)).toEqual([
      { path: 'temporary:shots/checkout.png', source: 'temporary' },
      { path: 'temporary:notes.md', source: 'temporary' },
    ]);
    expect(rankSuggestions('frame', '', artifacts, files, temporary).map((entry) => entry.path)).toContain(
      'temporary:shots/checkout.png',
    );
    expect(rankSuggestions('frame', '', artifacts, files, temporary).map((entry) => entry.path)).not.toContain(
      'temporary:notes.md',
    );
    expect(rankSuggestions('story', '', artifacts, files, temporary)).toEqual([
      { path: 'apps/shop/src/Checkout.stories.tsx', source: 'workspace' },
    ]);
  });
});

describe('storyRefFrom', () => {
  it('splits at the first /src/ and keeps the whole path otherwise', () => {
    expect(storyRefFrom('apps/shop/src/Checkout.stories.tsx')).toEqual({
      projectPath: 'apps/shop',
      storyPath: 'src/Checkout.stories.tsx',
    });
    expect(storyRefFrom('Checkout.stories.tsx')).toEqual({ storyPath: 'Checkout.stories.tsx' });
  });
});

describe('viewportPoint', () => {
  it('maps a screen offset through pan and zoom', () => {
    expect(viewportPoint('translate(100px, 50px) scale(2)', 300, 250)).toEqual({ x: 100, y: 100 });
    expect(viewportPoint('none', 0, 0)).toBeUndefined();
  });
});
