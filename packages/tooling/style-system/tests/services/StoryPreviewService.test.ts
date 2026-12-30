import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { BaseBundlerService, RenderOptions } from '../../src/services/BundlerService';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { StoryPreviewService } from '../../src/services/StoryPreviewService';

const roots: string[] = [];

function createWorkspace(): { root: string; appPath: string; storyFilePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-preview-'));
  roots.push(root);
  const appPath = path.join(root, 'apps', 'example');
  const storyFilePath = path.join(appPath, 'Button.stories.tsx');
  fs.mkdirSync(appPath, { recursive: true });
  fs.writeFileSync(
    storyFilePath,
    `export default { title: 'Example/Button' };\nexport const Primary = { name: 'Main button' };\n`,
  );
  return { root, appPath, storyFilePath };
}

function fakeBundler(html = '<!doctype html><div>preview</div>'): BaseBundlerService {
  return {
    prerenderComponent: async ({ appPath }: RenderOptions) => {
      const outputDirectory = path.join(appPath, '.tmp', 'dist-test');
      const htmlFilePath = path.join(outputDirectory, 'preview.html');
      await fs.promises.mkdir(outputDirectory, { recursive: true });
      await fs.promises.writeFile(htmlFilePath, html);
      return { htmlFilePath };
    },
  } as unknown as BaseBundlerService;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('StoryPreviewService', () => {
  it('builds an exact story export and disposes only its owned artifact', async () => {
    const { root, appPath, storyFilePath } = createWorkspace();
    const service = new StoryPreviewService({
      host: createNodeStyleSystemHost(),
      workspaceRoot: root,
      configLoader: async () => ({ type: 'tailwind' }),
      bundlerFactory: () => fakeBundler(),
    });

    const preview = await service.build({
      appPath,
      storyFilePath,
      storyExport: 'Primary',
    });

    expect(preview.identity).toEqual({
      storyFilePath: 'apps/example/Button.stories.tsx',
      storyExport: 'Primary',
    });
    expect(preview.sourceFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.html).toContain('preview');
    expect(await service.dispose(preview.handle)).toBe(true);
    expect(fs.existsSync(path.join(appPath, '.tmp', 'dist-test'))).toBe(false);
    expect(await service.dispose(preview.handle)).toBe(false);
  });

  it('rejects display names in place of exact story exports', async () => {
    const { root, appPath, storyFilePath } = createWorkspace();
    const service = new StoryPreviewService({
      host: createNodeStyleSystemHost(),
      workspaceRoot: root,
      configLoader: async () => ({ type: 'tailwind' }),
      bundlerFactory: () => fakeBundler(),
    });

    await expect(service.build({ appPath, storyFilePath, storyExport: 'Main button' })).rejects.toThrow(
      'exact JavaScript named export',
    );
  });

  it('rejects story paths that escape the workspace through a symlink', async () => {
    const { root, appPath } = createWorkspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'story-preview-outside-'));
    roots.push(outside);
    const outsideStory = path.join(outside, 'Outside.stories.tsx');
    fs.writeFileSync(outsideStory, `export default { title: 'Outside' }; export const Primary = {};`);
    const linkedStory = path.join(appPath, 'Linked.stories.tsx');
    fs.symlinkSync(outsideStory, linkedStory);
    const service = new StoryPreviewService({ workspaceRoot: root, host: createNodeStyleSystemHost() });

    await expect(service.build({ appPath, storyFilePath: linkedStory, storyExport: 'Primary' })).rejects.toThrow(
      'storyFilePath must remain inside the workspace root',
    );
  });
});
