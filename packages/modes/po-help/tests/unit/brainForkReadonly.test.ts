import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createBrainNamespace } from '../../src/services/brain';

describe('brain namespace fork-readonly projection', () => {
  it('exposes only approved read-only metadata members and omits raw prompt exports', async () => {
    const readPromptText = vi.fn(() => 'secret system prompt');
    const previewPrompt = vi.fn(() => undefined);
    let active = true;
    const ns = createBrainNamespace({
      sessionId: 's1',
      assertActive: () => {
        if (!active) throw new Error('inactive');
      },
      service: {
        services: () => ({ scope: { level: 'session', id: 's1' }, packages: [], services: [], links: [] }) as never,
        slots: () => ({ scope: { level: 'session', id: 's1' }, slots: [], fills: [] }) as never,
      },
      session: {
        readPromptText,
        previewPrompt,
        inspectPrompt: () => undefined,
        inspectCapabilities: (() => undefined) as never,
      },
      operations: () => ({ tools: [], namespaces: [] }) as never,
      lifecycle: (() => undefined) as never,
    });

    let dispose: (() => void) | undefined;
    const bound = ns.bind({
      sessionId: 's1',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose(fn: () => void | Promise<void>) {
        dispose = () => {
          void fn();
        };
      },
    } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<string, unknown>;

    expect(Object.keys(bound).sort()).toEqual([
      'graph',
      'lifecycle',
      'operations',
      'prompt',
      'related',
      'services',
      'skills',
      'slots',
    ]);
    expect(bound.promptText).toBeUndefined();
    expect(bound.previewPrompt).toBeUndefined();
    expect(bound.node).toBeUndefined();

    expect(await (bound.services as () => Promise<unknown>)()).toBeTruthy();
    expect(readPromptText).not.toHaveBeenCalled();
    expect(previewPrompt).not.toHaveBeenCalled();

    active = false;
    await expect((bound.services as () => Promise<unknown>)()).rejects.toThrow('inactive');
    active = true;
    dispose?.();
    await expect((bound.services as () => Promise<unknown>)()).rejects.toThrow('disposed');
  });
});
