import { EventEmitter } from 'node:events';

import type { ElementHandle, Frame, Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index.js';
import { SensitiveInputError } from '../../src/dataTypes/SensitiveInputError.js';
import {
  assertCaptureAllowed,
  bindSensitiveInputAsyncContext,
  assertPageCaptureAllowed,
  getRuntimeSuppressionId,
  hasInputTemplate,
  inputPinned,
  isCaptureSuppressed,
  isPageCaptureSuppressed,
  isTracing,
  markTracing,
  onCaptureSuppressed,
  parseInputTemplate,
  readSensitiveInputPolicy,
  redactInputValues,
  resolveInputTemplate,
  runWithSensitiveInput,
  type SensitiveInputPolicy,
  sensitiveInputMessage,
  sensitiveOrigin,
  suppressCapture,
} from '../../src/services/SensitiveInputPolicy.js';

bindSensitiveInputAsyncContext(nodeAsyncContext());

const ORIGIN = 'https://login.example.com';

function policy(overrides: Partial<SensitiveInputPolicy> = {}): SensitiveInputPolicy {
  return {
    allowedOrigins: [ORIGIN],
    generation: 1,
    currentGeneration: () => 1,
    signal: new AbortController().signal,
    resolveSecret: vi.fn(async () => 'pa55'),
    readEnv: (name) => (name === 'USER' ? 'ada' : undefined),
    onResolved: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('parseInputTemplate', () => {
  it('splits text, env and secret references', () => {
    // Arrange
    const template = 'id:${env.USER}/${secret.PASS}${secrets.OTHER}';

    // Act
    const parts = parseInputTemplate(template);

    // Assert
    expect(parts).toEqual([
      { kind: 'text', text: 'id:' },
      { kind: 'env', name: 'USER' },
      { kind: 'text', text: '/' },
      { kind: 'secret', name: 'PASS' },
      { kind: 'secret', name: 'OTHER' },
    ]);
  });

  it.each([
    ['${secret.A B}'],
    ['${secret.A'],
    ['${other.A}'],
    ['{{ secrets.A | upcase }}'],
    ['{% if x %}${secret.A}'],
    ['plain text'],
  ])('refuses %s without quoting it', (template) => {
    // Arrange / Act
    const parse = () => parseInputTemplate(template);

    // Assert
    expect(parse).toThrow(new SensitiveInputError({ message: 'Unsupported input template' }));
  });

  it('caps the number of references', () => {
    // Arrange
    const template = '${env.A}'.repeat(17);

    // Act / Assert
    expect(() => parseInputTemplate(template)).toThrow('Unsupported input template');
  });
});

describe('Liquid input', () => {
  it('resolves standard Liquid secret and env interpolation through the pinned policy', async () => {
    const active = policy();
    expect(await resolveInputTemplate(parseInputTemplate('{{ env.USER }}:{{ secrets.PASS }}'), active, ORIGIN)).toBe(
      'ada:pa55',
    );
    expect(active.onResolved).toHaveBeenCalledWith('pa55');
  });
});

describe('hasInputTemplate', () => {
  it('detects both template syntaxes and ignores plain text', () => {
    // Arrange / Act / Assert
    expect(hasInputTemplate('${secret.A}')).toBe(true);
    expect(hasInputTemplate('{{ secrets.A }}')).toBe(true);
    expect(hasInputTemplate('hello {world}')).toBe(false);
  });
});

describe('ambient policy', () => {
  it('is visible only inside runWithSensitiveInput', () => {
    // Arrange
    const active = policy();

    // Act
    const inside = runWithSensitiveInput(active, () => readSensitiveInputPolicy());
    const without = runWithSensitiveInput(undefined, () => readSensitiveInputPolicy());

    // Assert
    expect(inside).toBe(active);
    expect(without).toBeUndefined();
    expect(readSensitiveInputPolicy()).toBeUndefined();
  });
});

describe('sensitiveOrigin', () => {
  it('returns the origin of an http(s) url', () => {
    // Arrange / Act / Assert
    expect(sensitiveOrigin('https://login.example.com/path?q=1')).toBe(ORIGIN);
  });

  it.each([['about:blank'], ['file:///etc/passwd'], ['https://user:pw@example.com/'], ['not a url']])(
    'refuses %s',
    (url) => {
      // Arrange / Act / Assert
      expect(() => sensitiveOrigin(url)).toThrow('Sensitive input target origin is unsupported');
    },
  );
});

describe('resolveInputTemplate', () => {
  it('resolves env and secrets for an allowed origin and reports each secret', async () => {
    // Arrange
    const active = policy();

    // Act
    const value = await resolveInputTemplate(parseInputTemplate('${env.USER}:${secret.PASS}'), active, ORIGIN);

    // Assert
    expect(value).toBe('ada:pa55');
    expect(active.resolveSecret).toHaveBeenCalledWith('PASS', ORIGIN, active.signal);
    expect(active.onResolved).toHaveBeenCalledWith('pa55');
  });

  it('refuses a secret for an origin outside the allow list', async () => {
    // Arrange
    const active = policy();

    // Act
    const resolving = resolveInputTemplate(parseInputTemplate('${secret.PASS}'), active, 'https://evil.test');

    // Assert
    await expect(resolving).rejects.toThrow('Sensitive input origin is not authorized');
    expect(active.resolveSecret).not.toHaveBeenCalled();
  });

  it('allows env-only templates on any http origin', async () => {
    // Arrange / Act
    const value = await resolveInputTemplate(parseInputTemplate('${env.USER}'), policy(), 'https://other.test');

    // Assert
    expect(value).toBe('ada');
  });

  it('refuses an undeclared env name', async () => {
    // Arrange / Act / Assert
    await expect(resolveInputTemplate(parseInputTemplate('${env.HOME}'), policy(), ORIGIN)).rejects.toThrow(
      'Input template resolution failed',
    );
  });

  it('refuses an empty secret', async () => {
    // Arrange
    const active = policy({ resolveSecret: async () => '' });

    // Act / Assert
    await expect(resolveInputTemplate(parseInputTemplate('${secret.PASS}'), active, ORIGIN)).rejects.toThrow(
      'Input template resolution failed',
    );
  });

  it('discards a value resolved under an older profile generation', async () => {
    // Arrange
    const active = policy({ currentGeneration: () => 2 });

    // Act / Assert
    await expect(resolveInputTemplate(parseInputTemplate('${secret.PASS}'), active, ORIGIN)).rejects.toThrow(
      'Profile changed during sensitive input',
    );
  });

  it('stops when the policy signal is aborted', async () => {
    // Arrange
    const controller = new AbortController();
    controller.abort();

    // Act / Assert
    await expect(
      resolveInputTemplate(parseInputTemplate('${env.USER}'), policy({ signal: controller.signal }), ORIGIN),
    ).rejects.toBeDefined();
  });
});

describe('sensitiveInputMessage', () => {
  it('passes safe errors through and hides others', () => {
    // Arrange / Act / Assert
    expect(sensitiveInputMessage(new SensitiveInputError({ message: 'safe' }))).toBe('safe');
    expect(sensitiveInputMessage(new Error('value pa55 leaked'))).toBe('Sensitive input failed');
  });
});

describe('capture suppression', () => {
  it('suppresses an extension page until it is released', () => {
    // Arrange / Act
    suppressCapture('ext-page');

    // Assert
    expect(isCaptureSuppressed('ext-page')).toBe(true);
    expect(() => assertCaptureAllowed('ext-page')).toThrow('Capture is suppressed');
    expect(() => assertCaptureAllowed('other-page')).not.toThrow();
  });

  it('lifts on main-frame navigation and close, not on subframe navigation', () => {
    // Arrange
    const emitter = new EventEmitter();
    const mainFrame = {} as Frame;
    const page = Object.assign(emitter, { mainFrame: () => mainFrame }) as unknown as Page;
    suppressCapture('pw-page', page);

    // Act
    emitter.emit('framenavigated', {} as Frame);
    const afterSubframe = isCaptureSuppressed('pw-page');
    emitter.emit('framenavigated', mainFrame);

    // Assert
    expect(afterSubframe).toBe(true);
    expect(isCaptureSuppressed('pw-page')).toBe(false);

    // Arrange (close)
    suppressCapture('pw-page-2', page);

    // Act
    emitter.emit('close');

    // Assert
    expect(isCaptureSuppressed('pw-page-2')).toBe(false);
  });

  it('isolates suppression by (runtimeId, generation, pageId) and fails closed for unscoped checks', () => {
    const scopeA1 = { runtimeId: 'rt-a', generation: 1 };
    const scopeA2 = { runtimeId: 'rt-a', generation: 2 };
    const scopeB1 = { runtimeId: 'rt-b', generation: 1 };

    suppressCapture('shared-page', undefined, scopeA1);

    expect(isCaptureSuppressed('shared-page', scopeA1)).toBe(true);
    expect(isCaptureSuppressed('shared-page', scopeA2)).toBe(false);
    expect(isCaptureSuppressed('shared-page', scopeB1)).toBe(false);
    expect(() => assertCaptureAllowed('shared-page', scopeA2)).not.toThrow();
    expect(() => assertCaptureAllowed('shared-page', scopeB1)).not.toThrow();
    expect(isCaptureSuppressed('shared-page')).toBe(true);

    const emitter1 = new EventEmitter();
    const mainFrame1 = {} as Frame;
    const page1 = Object.assign(emitter1, { mainFrame: () => mainFrame1 }) as unknown as Page;
    suppressCapture('fenced-page', page1, scopeA1);
    suppressCapture('fenced-page', undefined, scopeA2);

    emitter1.emit('framenavigated', mainFrame1);

    expect(isCaptureSuppressed('fenced-page', scopeA1)).toBe(false);
    expect(isCaptureSuppressed('fenced-page', scopeA2)).toBe(true);
    expect(emitter1.listenerCount('close')).toBe(0);
    expect(emitter1.listenerCount('framenavigated')).toBe(0);

    const emitter2 = new EventEmitter();
    const mainFrame2 = {} as Frame;
    const page2 = Object.assign(emitter2, { mainFrame: () => mainFrame2 }) as unknown as Page;
    suppressCapture('closed-page', page2, scopeB1);
    emitter2.emit('close');
    expect(isCaptureSuppressed('closed-page', scopeB1)).toBe(false);
    expect(emitter2.listenerCount('framenavigated')).toBe(0);
    expect(emitter2.listenerCount('close')).toBe(0);
  });

  it('fences live page tokens within a runtime and derives stable runtime ids', () => {
    const runtimeA = {};
    const runtimeB = {};
    const runtimeIdA = getRuntimeSuppressionId(runtimeA);
    const runtimeIdB = getRuntimeSuppressionId(runtimeB);
    expect(runtimeIdA).toBe(getRuntimeSuppressionId(runtimeA));
    expect(runtimeIdA).not.toBe(runtimeIdB);

    const oldPage = {} as Page;
    const newPage = {} as Page;
    suppressCapture('token-page', undefined, { runtimeId: runtimeIdA, generation: 1, pageToken: oldPage });

    expect(isPageCaptureSuppressed('token-page', runtimeIdA, oldPage)).toBe(true);
    expect(isPageCaptureSuppressed('token-page', runtimeIdA, newPage)).toBe(false);
    expect(isPageCaptureSuppressed('token-page', runtimeIdB, oldPage)).toBe(false);
    expect(() => assertPageCaptureAllowed('token-page', runtimeIdA, oldPage)).toThrow('Capture is suppressed');
    expect(() => assertPageCaptureAllowed('token-page', runtimeIdA, newPage)).not.toThrow();
    expect(() => assertPageCaptureAllowed('token-page', runtimeIdB, oldPage)).not.toThrow();
  });

  it('notifies invalidation listeners synchronously on entry and isolates listener errors', () => {
    const events: Array<{ pageId: string; runtimeId: string; generation: number }> = [];
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const offThrowing = onCaptureSuppressed(() => {
      throw new Error('listener boom');
    });
    const off = onCaptureSuppressed((event) => events.push(event));

    try {
      const scope = {
        runtimeId: 'rt-notify',
        generation: 3,
        emitWarning: (msg: string, opts?: { readonly code?: string }) => process.emitWarning(msg, opts),
      };
      suppressCapture('notify-page', undefined, scope);
      suppressCapture('notify-page', undefined, scope);
      expect(events).toEqual([{ pageId: 'notify-page', runtimeId: 'rt-notify', generation: 3 }]);
      expect(isCaptureSuppressed('notify-page', scope)).toBe(true);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        'A capture invalidation listener failed. Capture remains suppressed.',
        { code: 'BROWSE_CAPTURE_INVALIDATION_FAILED' },
      );

      off();
      suppressCapture('notify-page-2', undefined, scope);
      expect(events).toHaveLength(1);
    } finally {
      warning.mockRestore();
      offThrowing();
      off();
    }
  });

  it('logs safe redacted warnings via injected logger and preserves listener isolation when emitWarning is omitted or throws', () => {
    const events: Array<{ pageId: string; runtimeId: string; generation: number }> = [];
    const warn = vi.fn();
    const offThrowing = onCaptureSuppressed(() => {
      throw new Error('secret-token-should-not-leak');
    });
    const offHealthy = onCaptureSuppressed((event) => events.push(event));

    try {
      suppressCapture('notify-default-warn', undefined, {
        runtimeId: 'rt-warn',
        generation: 1,
        logger: { warn },
      });
      expect(events).toEqual([{ pageId: 'notify-default-warn', runtimeId: 'rt-warn', generation: 1 }]);
      expect(warn).toHaveBeenCalledWith('A capture invalidation listener failed. Capture remains suppressed.', {
        code: 'BROWSE_CAPTURE_INVALIDATION_FAILED',
        errorKind: 'Error',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token-should-not-leak');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('notify-default-warn');

      warn.mockClear();
      suppressCapture('notify-emitter-throws', undefined, {
        runtimeId: 'rt-warn',
        generation: 2,
        logger: { warn },
        emitWarning: () => {
          throw new Error('emitter-secret-should-not-leak');
        },
      });
      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({ pageId: 'notify-emitter-throws', runtimeId: 'rt-warn', generation: 2 });
      expect(warn).toHaveBeenCalledWith('A capture invalidation listener failed. Capture remains suppressed.', {
        code: 'BROWSE_CAPTURE_INVALIDATION_FAILED',
        errorKind: 'Error',
        warningEmitterErrorKind: 'Error',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token-should-not-leak');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('emitter-secret-should-not-leak');
    } finally {
      offThrowing();
      offHealthy();
    }
  });

  it('tracks tracing per context', () => {
    // Arrange
    const context = {};

    // Act
    markTracing(context, true);
    const active = isTracing(context);
    markTracing(context, false);

    // Assert
    expect(active).toBe(true);
    expect(isTracing(context)).toBe(false);
    expect(isTracing(undefined)).toBe(false);
  });
});

describe('redactInputValues', () => {
  it('replaces typed values and keeps other arguments', () => {
    // Arrange / Act
    const redacted = redactInputValues({ selector: '#pw', value: 'a', text: 'b', sensitiveValue: 'c' });

    // Assert
    expect(redacted).toEqual({
      selector: '#pw',
      value: '[redacted]',
      text: '[redacted]',
      sensitiveValue: '[redacted]',
    });
  });
});

describe('inputPinned', () => {
  function target(urls: string[], options: { detached?: boolean; handle?: boolean } = {}) {
    let call = 0;
    const frame = {
      url: () => urls[Math.min(call++, urls.length - 1)]!,
      isDetached: () => options.detached ?? false,
    } as unknown as Frame;
    const handle = {
      ownerFrame: vi.fn(async () => frame),
      dispose: vi.fn(async () => undefined),
    } as unknown as ElementHandle;
    const locator = {
      elementHandle: vi.fn(async () => (options.handle === false ? null : handle)),
    } as unknown as Locator;
    return { locator, handle };
  }

  it('types the resolved value into the pinned handle and disposes it', async () => {
    // Arrange
    const { locator, handle } = target([`${ORIGIN}/login`]);
    const input = vi.fn(async () => undefined);

    // Act
    await inputPinned(locator, parseInputTemplate('${secret.PASS}'), policy(), 1000, input);

    // Assert
    expect(input).toHaveBeenCalledWith(handle, 'pa55');
    expect(handle.dispose).toHaveBeenCalled();
  });

  it.each(['abort', 'generation', 'origin'] as const)('refuses %s during the final frame lookup', async (change) => {
    const { locator, handle } = target([`${ORIGIN}/login`]);
    const frame = await handle.ownerFrame();
    const controller = new AbortController();
    let generation = 1;
    const active = policy({ signal: controller.signal, generation, currentGeneration: () => generation });
    vi.mocked(handle.ownerFrame)
      .mockImplementationOnce(async () => frame)
      .mockImplementationOnce(async () => {
        if (change === 'abort') controller.abort();
        if (change === 'generation') generation += 1;
        if (change === 'origin') vi.spyOn(frame!, 'url').mockReturnValue('https://evil.test');
        return frame;
      });
    const input = vi.fn(async () => undefined);
    await expect(inputPinned(locator, parseInputTemplate('{{ secrets.PASS }}'), active, 1000, input)).rejects.toThrow();
    expect(input).not.toHaveBeenCalled();
    expect(handle.dispose).toHaveBeenCalled();
  });

  it('refuses when the frame moved to another origin before typing', async () => {
    // Arrange
    const { locator, handle } = target([`${ORIGIN}/login`, 'https://login.example.com.evil.test/']);
    const input = vi.fn(async () => undefined);

    // Act
    const typing = inputPinned(locator, parseInputTemplate('${secret.PASS}'), policy(), 1000, input);

    // Assert
    await expect(typing).rejects.toThrow('Sensitive input target changed');
    expect(input).not.toHaveBeenCalled();
    expect(handle.dispose).toHaveBeenCalled();
  });

  it('refuses a detached frame', async () => {
    // Arrange
    const { locator } = target([`${ORIGIN}/login`], { detached: true });

    // Act / Assert
    await expect(inputPinned(locator, parseInputTemplate('${secret.PASS}'), policy(), 1000, vi.fn())).rejects.toThrow(
      'Sensitive input target changed',
    );
  });

  it('refuses a missing element', async () => {
    // Arrange
    const { locator } = target([`${ORIGIN}/login`], { handle: false });

    // Act / Assert
    await expect(inputPinned(locator, parseInputTemplate('${secret.PASS}'), policy(), 1000, vi.fn())).rejects.toThrow(
      'Sensitive input target is unavailable',
    );
  });
});
