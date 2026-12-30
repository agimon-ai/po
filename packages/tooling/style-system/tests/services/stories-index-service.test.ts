/**
 * StoriesIndexService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { StoriesIndexService } from '../../src/services/StoriesIndexService';
import type { ComponentInfo } from '../../src/services/StoriesIndexService/types';

describe('StoriesIndexService', () => {
  let service: StoriesIndexService;
  const tempRoots: string[] = [];

  beforeEach(() => {
    service = new StoriesIndexService({ host: createNodeStyleSystemHost() });
  });

  afterEach(() => {
    for (const tempRoot of tempRoots.splice(0)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  describe('getAllComponents', () => {
    it('should return empty array when no components indexed', () => {
      const result = service.getAllComponents();

      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(0);
    });
  });

  describe('getComponentByTitle', () => {
    it('should return undefined for non-existent component', () => {
      const result = service.getComponentByTitle('NonExistent/Component');

      expect(result).toBeUndefined();
    });

    it('should return undefined for empty title', () => {
      const result = service.getComponentByTitle('');

      expect(result).toBeUndefined();
    });
  });

  describe('findComponentByName', () => {
    it('should return undefined when no components match', () => {
      const result = service.findComponentByName('Button');

      expect(result).toBeUndefined();
    });

    it('should handle empty search string', () => {
      const result = service.findComponentByName('');

      expect(result).toBeUndefined();
    });

    it('should handle special characters in search', () => {
      const result = service.findComponentByName('Button@#$%');

      expect(result).toBeUndefined();
    });

    it('should prefer a component from the requested app when names collide', () => {
      const componentIndex = (service as unknown as { componentIndex: Map<string, ComponentInfo> }).componentIndex;
      const shared = {
        title: 'Shared/TemplateStyleGuide',
        filePath: '/workspace/packages/frontend/ui/TemplateStyleGuide.stories.tsx',
      } as ComponentInfo;
      const app = {
        title: 'Apps/Event/TemplateStyleGuide',
        filePath: '/workspace/apps/boomlink-template-event/src/TemplateStyleGuide.stories.tsx',
      } as ComponentInfo;
      componentIndex.set(shared.title, shared);
      componentIndex.set(app.title, app);
      (service as unknown as { monorepoRoot: string }).monorepoRoot = '/workspace';

      const result = service.findComponentByName('TemplateStyleGuide', 'apps/boomlink-template-event');

      expect(result).toBe(app);
    });

    it('should match an intermediate title segment in the requested app', () => {
      const componentIndex = (service as unknown as { componentIndex: Map<string, ComponentInfo> }).componentIndex;
      const shared = {
        title: 'Shared/UsageMeter',
        filePath: '/workspace/packages/frontend/ui/UsageMeter.stories.tsx',
      } as ComponentInfo;
      const app = {
        title: 'Unsendbox/UsageMeter/View',
        filePath: '/workspace/apps/unsendbox-native-app/src/components/UsageMeter/View.stories.tsx',
      } as ComponentInfo;
      componentIndex.set(shared.title, shared);
      componentIndex.set(app.title, app);
      (service as unknown as { monorepoRoot: string }).monorepoRoot = '/workspace';

      const result = service.findComponentByName('UsageMeter', 'apps/unsendbox-native-app');

      expect(result).toBe(app);
    });
  });

  describe('getComponentsByTags', () => {
    it('should return empty array when no components have matching tags', () => {
      const result = service.getComponentsByTags(['nonexistent-tag']);

      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(0);
    });

    it('should return all components when no tags filter provided', () => {
      const result = service.getComponentsByTags();

      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });

    it('should return all components when empty tags array provided', () => {
      const result = service.getComponentsByTags([]);

      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('initialization bounds', () => {
    it('scans only configured roots plus exact story files', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stories-index-scope-'));
      tempRoots.push(root);
      const sharedStory = path.join(root, 'packages', 'frontend', 'ui', 'Button.stories.ts');
      const appStory = path.join(root, 'apps', 'example', 'Card.stories.ts');
      const unrelatedStory = path.join(root, 'apps', 'other', 'Ignored.stories.ts');
      for (const filePath of [sharedStory, appStory, unrelatedStory]) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
      }
      fs.writeFileSync(sharedStory, "export default { title: 'Shared/Button' }; export const Default = {};\n");
      fs.writeFileSync(appStory, "export default { title: 'Example/Card' }; export const Default = {};\n");
      fs.writeFileSync(unrelatedStory, "export default { title: 'Other/Ignored' }; export const Default = {};\n");
      const scoped = new StoriesIndexService({
        host: createNodeStyleSystemHost(),
        workspaceRoot: root,
        searchRoots: ['packages/frontend'],
        storyFiles: [appStory],
      });

      const result = await scoped.initialize();

      expect(result.totalFiles).toBe(2);
      expect(
        scoped
          .getAllComponents()
          .map((component) => component.title)
          .sort(),
      ).toEqual(['Example/Card', 'Shared/Button']);
    });

    it('keeps canonical file identities when story titles collide', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stories-index-identity-'));
      tempRoots.push(root);
      const firstStory = path.join(root, 'apps', 'first', 'Button.stories.ts');
      const secondStory = path.join(root, 'apps', 'second', 'Button.stories.ts');
      for (const filePath of [firstStory, secondStory]) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(
          filePath,
          "export default { title: 'Shared/Button' }; export const Primary = { name: 'Main button' };\n",
        );
      }
      const indexed = new StoriesIndexService({
        host: createNodeStyleSystemHost(),
        workspaceRoot: root,
        searchRoots: [],
        storyFiles: [firstStory, secondStory],
      });

      await indexed.initialize();

      expect(indexed.getAllComponents()).toHaveLength(2);
      expect(indexed.getComponentByFilePath(firstStory)?.storyExports).toEqual(['Primary']);
      expect(indexed.getComponentByFilePath(secondStory)?.stories).toEqual(['Main button']);
    });

    it('indexes a default export that aliases a named meta export', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stories-index-named-meta-'));
      tempRoots.push(root);
      const storyPath = path.join(root, 'Card.stories.ts');
      fs.writeFileSync(
        storyPath,
        "export const meta = { title: 'Named/Card' };\nexport default meta;\nexport const Default = {};\n",
      );
      const indexed = new StoriesIndexService({
        workspaceRoot: root,
        host: createNodeStyleSystemHost(),
        searchRoots: [],
        storyFiles: [storyPath],
      });

      await indexed.initialize();

      expect(indexed.getComponentByFilePath(storyPath)?.title).toBe('Named/Card');
      expect(indexed.getComponentByFilePath(storyPath)?.storyExports).toEqual(['Default']);
    });

    it('never exceeds configured parsing concurrency', async () => {
      const storyFiles = Array.from({ length: 12 }, (_, index) => path.join(os.tmpdir(), `story-${index}.stories.ts`));
      const bounded = new StoriesIndexService({
        host: createNodeStyleSystemHost(),
        searchRoots: [],
        storyFiles,
        concurrency: 2,
      });
      let active = 0;
      let maxActive = 0;
      const indexStoryFile = vi.fn(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
      });
      (bounded as unknown as { indexStoryFile: typeof indexStoryFile }).indexStoryFile = indexStoryFile;

      const result = await bounded.initialize();

      expect(result.successCount).toBe(storyFiles.length);
      expect(maxActive).toBe(2);
    });

    it('reuses content-hashed parses across service instances', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stories-index-cache-'));
      tempRoots.push(root);
      const storyPath = path.join(root, 'Button.stories.ts');
      fs.writeFileSync(storyPath, "export default { title: 'Cache/Button' }; export const Default = {};\n");
      await new StoriesIndexService({
        workspaceRoot: root,
        host: createNodeStyleSystemHost(),
        searchRoots: [],
        storyFiles: [storyPath],
      }).initialize();
      const cached = new StoriesIndexService({
        workspaceRoot: root,
        host: createNodeStyleSystemHost(),
        searchRoots: [],
        storyFiles: [storyPath],
      });
      const parseStoryFile = vi.fn(() => null);
      (cached as unknown as { parseStoryFile: typeof parseStoryFile }).parseStoryFile = parseStoryFile;

      await cached.initialize();

      expect(parseStoryFile).not.toHaveBeenCalled();
      expect(cached.getComponentByTitle('Cache/Button')).toBeDefined();
    });
  });

  describe('clear', () => {
    it('should clear both component indexes', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stories-index-clear-'));
      tempRoots.push(root);
      const storyPath = path.join(root, 'Button.stories.ts');
      fs.writeFileSync(storyPath, "export default { title: 'Clear/Button' }; export const Default = {};\n");
      const indexed = new StoriesIndexService({
        workspaceRoot: root,
        host: createNodeStyleSystemHost(),
        searchRoots: [],
        storyFiles: [storyPath],
      });
      await indexed.initialize();

      indexed.clear();

      expect(indexed.getAllComponents()).toHaveLength(0);
      expect(indexed.getComponentByFilePath(storyPath)).toBeUndefined();
    });
  });
});
