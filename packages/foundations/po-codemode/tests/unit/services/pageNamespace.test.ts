import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoBrowserService } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createPageNamespace } from '../../../src/services/pageNamespace';

const page = { url: 'https://example.com/', status: 200, title: 'Example' };

function browser(): PoBrowserService {
  return {
    abiVersion: 1,
    fetchPage: vi.fn(async () => ({ ...page, text: 'hello', truncated: false })),
    snapshot: vi.fn(async () => ({ ...page, html: '<p>hello</p>', links: [], truncated: false })),
    screenshot: vi.fn(async () => ({ ...page, data: 'iVBORw0KGgo=', mimeType: 'image/png' as const })),
  };
}

function bind(service: PoBrowserService, run: Partial<PoCodemodeRun> = {}) {
  const controller = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const members = createPageNamespace({
    run: Effect.runPromise,
    context: { sessionId: 'session' },
    browser: service,
  }).bind({
    sessionId: 'session',
    signal: controller.signal,
    onDispose: (cleanup) => void cleanups.push(cleanup),
    ...run,
  }) as Record<string, (input: unknown) => Promise<Record<string, unknown>>>;
  return {
    members,
    controller,
    dispose: async () => {
      for (const cleanup of cleanups) await cleanup();
    },
  };
}

describe('page namespace', () => {
  it.each(['fetchPage', 'snapshot', 'screenshot'])('rejects late %s results without emitting images', async (name) => {
    const emitImage = vi.fn();
    const current = bind(browser(), { emitImage });
    const pending = current.members[name]!(page.url);
    await current.dispose();
    await expect(pending).rejects.toThrow(/disposed/u);
    expect(emitImage).not.toHaveBeenCalled();
  });

  it('is portable and refuses another session', () => {
    const namespace = createPageNamespace({
      run: Effect.runPromise,
      context: { sessionId: 'session' },
      browser: browser(),
    });
    expect(namespace).toMatchObject({ name: 'page', portable: true });
    expect(() => namespace.bind({ sessionId: 'other', signal: new AbortController().signal, onDispose() {} })).toThrow(
      /another session/u,
    );
  });

  it('passes a URL string or { url } with the run signal, and validates input before the browser', async () => {
    const service = browser();
    const { members } = bind(service);
    await expect(members.fetchPage!('https://example.com/')).resolves.toMatchObject({ text: 'hello' });
    await expect(members.snapshot!({ url: 'https://example.com/' })).resolves.toMatchObject({ html: '<p>hello</p>' });
    expect(service.fetchPage).toHaveBeenCalledWith('https://example.com/', expect.any(AbortSignal));
    await expect(members.fetchPage!(42)).rejects.toThrow(/URL string or \{ url \}/u);
    await expect(members.fetchPage!({ url: '' })).rejects.toThrow(/nonempty/u);
    await expect(members.screenshot!({ url: 'https://example.com/', fullPage: 'yes' })).rejects.toThrow(/boolean/u);
    expect(service.fetchPage).toHaveBeenCalledOnce();
  });

  it('shows screenshots through emitImage and returns page info, not image data', async () => {
    const service = browser();
    const emitImage = vi.fn(() => ({ emitted: true as const }));
    const { members } = bind(service, { emitImage });
    const result = await members.screenshot!({ url: 'https://example.com/', fullPage: true });
    expect(result).toEqual({ ...page, shown: true });
    expect(emitImage).toHaveBeenCalledWith({ data: 'iVBORw0KGgo=', mimeType: 'image/png' });
    expect(service.screenshot).toHaveBeenCalledWith(
      { url: 'https://example.com/', fullPage: true },
      expect.any(AbortSignal),
    );
    const refused = bind(service, { emitImage: () => ({ emitted: false, warning: 'Image limit reached' }) });
    await expect(refused.members.screenshot!('https://example.com/')).resolves.toEqual({
      ...page,
      shown: false,
      warning: 'Image limit reached',
    });
  });

  it('refuses a screenshot without spending browser time when the host cannot show images', async () => {
    const service = browser();
    await expect(bind(service).members.screenshot!('https://example.com/')).rejects.toThrow(/shows images/u);
    expect(service.screenshot).not.toHaveBeenCalled();
  });

  it('refuses calls after the run ends', async () => {
    const service = browser();
    const ended = bind(service);
    await ended.dispose();
    await expect(ended.members.fetchPage!('https://example.com/')).rejects.toThrow(/disposed/u);
    const cancelled = bind(service);
    cancelled.controller.abort(new Error('cancelled'));
    await expect(cancelled.members.snapshot!('https://example.com/')).rejects.toThrow(/cancelled/u);
    expect(service.fetchPage).not.toHaveBeenCalled();
    expect(service.snapshot).not.toHaveBeenCalled();
  });
});

it('checks discovery against the bound namespace', () => {
  const namespace = createPageNamespace({
    run: Effect.runPromise,
    context: { sessionId: 'session' },
    browser: browser(),
  });
  assertCodemodeContract({
    namespace,
    run: { sessionId: 'session', signal: new AbortController().signal, onDispose() {} },
    examples: "page.fetchPage({ url: 'https://example.com' }); page.snapshot({ url: 'https://example.com' });",
  });
});
