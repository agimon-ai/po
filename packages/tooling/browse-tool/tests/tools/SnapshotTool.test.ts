/**
 * SnapshotTool Tests
 */

import path from 'node:path';

import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import { buildAccessibilityTree } from '../../src/extension/content/accessibility-tree';
import { locateElement } from '../../src/extension/content/element-locator';
import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { SnapshotTool } from '../../src/tools/SnapshotTool';

describe('Extension accessibility tree', () => {
  it('preserves normal UIDs during a peek and reads input type only from inputs', async () => {
    class Input {
      tagName = 'INPUT';
      type = 'search';
      children = [];
      getAttribute = () => null;
    }
    const input = new Input();
    const form = {
      tagName: 'FORM',
      type: input,
      children: [input],
      getAttribute: () => null,
      hasAttribute: () => false,
    };
    vi.stubGlobal('document', { body: form, activeElement: null });
    vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'visible' }));
    vi.stubGlobal('HTMLInputElement', Input);
    vi.stubGlobal('HTMLTextAreaElement', class {});
    vi.stubGlobal('HTMLOptionElement', class {});
    vi.stubGlobal('HTMLImageElement', class {});
    try {
      const tree = buildAccessibilityTree();
      expect(tree).toMatchObject({ role: 'form', children: [{ role: 'searchbox' }] });
      expect(buildAccessibilityTree(undefined, true)).toMatchObject({ uid: '', children: [{ uid: '' }] });
      expect(await locateElement({ uid: tree.children![0].uid })).toBe(input);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function createMockPage(): Page {
  const locator = {
    first: vi.fn(),
    count: vi.fn().mockResolvedValue(1),
    ariaSnapshot: vi.fn().mockResolvedValue('- heading "Test"'),
  };
  locator.first.mockReturnValue(locator);

  return {
    locator: vi.fn().mockReturnValue(locator),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    url: vi.fn().mockReturnValue('https://example.test/'),
  } as unknown as Page;
}

function createMockPageEntry(): PageEntry {
  return { id: 'page-1', page: createMockPage() } as unknown as PageEntry;
}

describe('SnapshotTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: SnapshotTool;

  beforeEach(() => {
    mockPageRegistry = { get: vi.fn().mockReturnValue(createMockPageEntry()) } as unknown as IPageRegistry;
    mockBrowserService = {};

    const mockToolExecutor = {
      execute: vi
        .fn()
        .mockImplementation(
          (
            _toolName: string,
            pageId: string,
            _args: Record<string, unknown>,
            playwrightExecutor: () => Promise<unknown>,
          ) => {
            const entry = mockPageRegistry.get(pageId);
            if (!entry) {
              return { content: [{ type: 'text', text: `Page "${pageId}" not found` }], isError: true };
            }
            return playwrightExecutor();
          },
        ),
    } as unknown as ToolExecutor;

    tool = new SnapshotTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      path,
      nodeToolFs(),
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_snapshot');
    expect(definition.description).toContain('accessibility tree');
    expect(definition.inputSchema).toBeDefined();
  });

  it('should return snapshot inline when under size threshold', async () => {
    const result = await tool.execute({ pageId: 'session-1' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect((result.content[0] as { text: string }).text).toBe('URL: https://example.test/\n- heading "Test"');
    expect(result.isError).toBeFalsy();
  });

  it('should save snapshot to file when over size threshold', async () => {
    const largeSnapshot = 'x'.repeat(20000);
    const locator = {
      first: vi.fn(),
      count: vi.fn().mockResolvedValue(1),
      ariaSnapshot: vi.fn().mockResolvedValue(largeSnapshot),
    };
    locator.first.mockReturnValue(locator);
    const mockPage = {
      locator: vi.fn().mockReturnValue(locator),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue('https://example.test/'),
    } as unknown as Page;
    mockPageRegistry.get = vi.fn().mockReturnValue({ id: 'page-1', page: mockPage });

    const result = await tool.execute({ pageId: 'session-1' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect((result.content[0] as { text: string }).text).toContain('Snapshot saved to:');
    expect(result.isError).toBeFalsy();
    const peek = await tool.execute({ pageId: 'session-1', peek: true });
    expect(peek.content[0]).toMatchObject({ text: `URL: https://example.test/\n${largeSnapshot}` });
  });

  it('should fall back from body to html when body snapshot is unavailable', async () => {
    const bodyLocator = {
      first: vi.fn(),
      count: vi.fn().mockResolvedValue(1),
      ariaSnapshot: vi.fn().mockRejectedValue(new Error('detached')),
    };
    bodyLocator.first.mockReturnValue(bodyLocator);

    const htmlLocator = {
      first: vi.fn(),
      count: vi.fn().mockResolvedValue(1),
      ariaSnapshot: vi.fn().mockResolvedValue('- heading "Fallback"'),
    };
    htmlLocator.first.mockReturnValue(htmlLocator);

    const mockPage = {
      locator: vi.fn((selector: string) => {
        if (selector === 'body') {
          return bodyLocator;
        }
        if (selector === 'html') {
          return htmlLocator;
        }
        throw new Error(`Unexpected selector: ${selector}`);
      }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue('https://example.test/'),
    } as unknown as Page;
    mockPageRegistry.get = vi.fn().mockReturnValue({ id: 'page-1', page: mockPage });

    const result = await tool.execute({ pageId: 'session-1' });

    expect(result.isError).toBeFalsy();
    expect((result.content[0] as { text: string }).text).toBe('URL: https://example.test/\n- heading "Fallback"');
    expect(mockPage.waitForTimeout).not.toHaveBeenCalled();
  });

  it('should respect custom sizeThreshold', async () => {
    const result = await tool.execute({ pageId: 'session-1', sizeThreshold: 5 });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect((result.content[0] as { text: string }).text).toContain('Snapshot saved to:');
    expect(result.isError).toBeFalsy();
  });

  it('should handle errors gracefully', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);
    const result = await tool.execute({ pageId: 'invalid' });
    expect(result.isError).toBe(true);
  });
  describe('diff and search', () => {
    const cards = Array.from(
      { length: 40 },
      (_, i) => `- article:\n  - heading "Product ${i}"\n  - button "Add to cart"`,
    );
    const before = ['- navigation:', ...cards].join('\n');
    const after = ['- navigation:', '- status: "Added to cart"', ...cards].join('\n');
    let url = 'https://shop.test/';
    const ariaSnapshot = vi.fn();

    beforeEach(() => {
      const locator = { first: vi.fn(), count: vi.fn().mockResolvedValue(1), ariaSnapshot };
      locator.first.mockReturnValue(locator);
      const page = {
        locator: vi.fn().mockReturnValue(locator),
        waitForTimeout: vi.fn(),
        url: vi.fn(() => url),
      } as unknown as Page;
      mockPageRegistry.get = vi.fn().mockReturnValue({ id: 'page-1', page });
      url = 'https://shop.test/';
      ariaSnapshot.mockReset();
    });

    const text = async (input: Record<string, unknown> = {}) =>
      ((await tool.execute({ pageId: 'page-1', sizeThreshold: 100_000, ...input })).content[0] as { text: string })
        .text;

    it('returns a small diff after a small change and a one-liner when nothing changed', async () => {
      ariaSnapshot.mockResolvedValueOnce(before).mockResolvedValueOnce(after).mockResolvedValueOnce(after);

      const full = await text();
      const diff = await text();
      const same = await text();

      expect(full).toContain('Product 39');
      expect(diff).toContain('+- status: "Added to cart"');
      expect(diff.length).toBeLessThan(full.length / 5);
      expect(same).toContain('No changes since the previous snapshot');
    });

    it('returns the full tree after navigation or with fresh', async () => {
      ariaSnapshot.mockResolvedValue(before);
      await text();
      expect(await text({ fresh: true })).toContain('Product 39');
      url = 'https://shop.test/other';
      expect(await text()).toContain('Product 39');
    });

    it('search returns matching lines with context', async () => {
      ariaSnapshot.mockResolvedValue(before);
      const result = await text({ search: 'product 3' });
      expect(result).toContain('heading "Product 3"');
      expect(result).not.toContain('Product 20');
      expect(await text({ search: 'nope' })).toContain('No matches found');
    });
  });

  it('applies the diff to extension-mode snapshots too', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `- button "Item ${i}" [uid=e${i}]`);
    const responses = [
      `URL: https://ext.test/\n${lines.join('\n')}`,
      `URL: https://ext.test/\n${[...lines, '- status "Saved" [uid=e99]'].join('\n')}`,
    ];
    const extensionExecutor = {
      execute: vi.fn(async () => ({ content: [{ type: 'text', text: responses.shift() }] })),
    } as unknown as ToolExecutor;
    const extensionTool = new SnapshotTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      extensionExecutor,
      path,
      nodeToolFs(),
    );

    await extensionTool.execute({ pageId: 'ext-page' });
    const second = ((await extensionTool.execute({ pageId: 'ext-page' })).content[0] as { text: string }).text;

    expect(second).toContain('+- status "Saved" [uid=e99]');
    expect(second).not.toContain('Item 0"');
  });
});
