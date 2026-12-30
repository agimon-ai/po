import { afterEach, describe, expect, it, vi } from 'vitest';

import { evaluateScriptHandler, waitForHandler } from '../../src/extension/tools/handlers/script.js';

describe('waitForHandler', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('handles timeout-only waits without using the content script path', async () => {
    vi.useFakeTimers();

    const promise = waitForHandler({ timeout: 250 }, {} as never, 123);
    await vi.advanceTimersByTimeAsync(250);

    await expect(promise).resolves.toEqual({
      content: [{ type: 'text', text: 'Waited for 250ms' }],
    });
  });

  it('adds a CSS selector hint to querySelector evaluation failures', async () => {
    vi.stubGlobal('chrome', {
      debugger: {
        attach: vi.fn().mockResolvedValue(undefined),
        sendCommand: vi.fn().mockResolvedValue({
          exceptionDetails: {
            exception: {
              description:
                "Failed to execute 'querySelectorAll' on 'Document': 'script[type=application/ld+json]' is not a valid selector.",
            },
          },
        }),
        detach: vi.fn().mockResolvedValue(undefined),
      },
    });

    const result = await evaluateScriptHandler(
      { script: 'document.querySelectorAll("script[type=application/ld+json]")' },
      {} as never,
      123,
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(
      'Hint: DOM querySelector APIs only accept CSS selectors',
    );
  });
});
