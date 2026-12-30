import { describe, expect, it } from 'vitest';

import { storyCardRequest } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/storyCanvas';

const node = (ref?: Record<string, string>) => ({ id: 'n1', type: 'story', ref });

describe('storyCardRequest', () => {
  it('makes a project-relative story path workspace-relative', () => {
    expect(storyCardRequest(node({ projectPath: 'apps/web', storyPath: 'src/Button.stories.tsx' }))).toEqual({
      appPath: 'apps/web',
      storyPath: 'apps/web/src/Button.stories.tsx',
    });
  });

  it('keeps a workspace-relative story path and the export', () => {
    expect(
      storyCardRequest(
        node({ projectPath: 'apps/web', storyPath: 'apps/web/src/Button.stories.tsx', storyExport: 'Primary' }),
      ),
    ).toEqual({ appPath: 'apps/web', storyPath: 'apps/web/src/Button.stories.tsx', storyExport: 'Primary' });
  });

  it('needs both a project and a story', () => {
    expect(storyCardRequest(node())).toBeUndefined();
    expect(storyCardRequest(node({ storyPath: 'src/Button.stories.tsx' }))).toBeUndefined();
  });
});
