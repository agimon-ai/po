import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessibilityNode } from '../../src/extension/content/accessibility-tree.js';

const sendMessageToContentScript = vi.fn();
vi.mock('../../src/extension/utils/contentScriptInjector.js', () => ({ sendMessageToContentScript }));

const { snapshotHandler } = await import('../../src/extension/tools/handlers/capture.js');

let uid = 0;
const node = (role: string, name?: string, children?: AccessibilityNode[]): AccessibilityNode => ({
  uid: `e${++uid}`,
  role,
  ...(name ? { name } : {}),
  ...(children ? { children } : {}),
});

describe('extension snapshotHandler', () => {
  const originalChrome = globalThis.chrome;

  beforeEach(() => {
    uid = 0;
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: { get: vi.fn(async () => ({ url: 'https://shop.test/' })) },
    } as unknown as typeof globalThis.chrome;
  });

  afterEach(() => {
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
  });

  it('renders compact role lines with uids and hoists unnamed wrappers', async () => {
    const cards = Array.from({ length: 40 }, (_, i) =>
      node('none', undefined, [
        node('none', undefined, [node('heading', `Product ${i}`), node('button', 'Add to cart')]),
      ]),
    );
    const tree = node('none', undefined, [node('navigation', 'Main'), ...cards]);
    sendMessageToContentScript.mockResolvedValue({ success: true, result: tree });

    const result = await snapshotHandler({}, {} as never, 7);
    const text = (result.content[0] as { text: string }).text;

    expect(text.startsWith('URL: https://shop.test/\n')).toBe(true);
    expect(text).toMatch(/^- heading "Product 0" \[uid=e\d+\]$/m);
    expect(text).not.toContain('- none');
    // Old format was pretty-printed JSON of the same tree.
    expect(text.length).toBeLessThan(JSON.stringify(tree, null, 2).length / 3);
  });
});
