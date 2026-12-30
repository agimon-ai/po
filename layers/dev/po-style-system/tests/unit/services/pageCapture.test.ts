import { describe, expect, it, vi } from 'vitest';

import { createStyleSystemPageCapture } from '../../../src/services/pageCapture';

describe('createStyleSystemPageCapture', () => {
  it('renders offline with scripts off, loads only data: URLs, and always releases the browser', async () => {
    const routed: string[] = [];
    const page = {
      setContent: vi.fn(async () => undefined),
      screenshot: vi.fn(async () => Buffer.from('png')),
    };
    const context = {
      route: vi.fn(async (_pattern: string, handler: (route: unknown) => unknown) => {
        for (const url of ['data:image/png;base64,AA', 'https://example.com/x.png', 'file:///etc/passwd'])
          await handler({
            request: () => ({ url: () => url }),
            continue: async () => routed.push(`continue ${url}`),
            abort: async () => routed.push(`abort ${url}`),
          });
      }),
      newPage: vi.fn(async () => page),
      close: vi.fn(async () => undefined),
    };
    const browser = { newContext: vi.fn(async () => context) };
    const release = vi.fn();
    const capture = createStyleSystemPageCapture(async () => ({ browser, release }) as never);

    const result = await capture.captureHtml({
      html: '<div id="root"></div>',
      width: 300,
      height: 200,
      darkMode: true,
    });

    expect(result.png).toBe(Buffer.from('png').toString('base64'));
    expect(browser.newContext).toHaveBeenCalledWith(
      expect.objectContaining({
        viewport: { width: 300, height: 200 },
        colorScheme: 'dark',
        javaScriptEnabled: false,
        offline: true,
      }),
    );
    expect(routed).toEqual([
      'continue data:image/png;base64,AA',
      'abort https://example.com/x.png',
      'abort file:///etc/passwd',
    ]);
    expect(context.close).toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);

    page.screenshot.mockRejectedValueOnce(new Error('crashed'));
    await expect(capture.captureHtml({ html: '', width: 1, height: 1, darkMode: false })).rejects.toThrow('crashed');
    expect(release).toHaveBeenCalledTimes(2);
  });
});
