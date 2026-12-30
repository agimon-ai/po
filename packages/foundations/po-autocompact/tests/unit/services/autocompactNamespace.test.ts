import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createAutocompactNamespace } from '../../../src/services/autocompactNamespace';

function setup(overrides: Partial<PoCodemodeRun> = {}) {
  const budget = { limitTokens: 100, usedTokens: 1, truncated: ['m'], references: [], omitted: [] };
  const snapshot = vi.fn(async () => ({
    cycle: 1,
    phase: 'idle',
    budget,
    entries: [
      { type: 'message', id: 'm', durableKind: 'pi.user', message: { role: 'user', content: 'a'.repeat(600) } },
      { type: 'compaction', id: 'n', summary: 'Migration choice', timestamp: 1000, tokensBefore: 1, retainedTail: [] },
    ],
  }));
  const mutate = vi.fn(async (_action: string, entryId: string, check: () => void) => {
    check();
    return { changed: true, entryId };
  });
  const compactActiveTool = vi.fn(async (req: { check: () => void; signal?: AbortSignal }) => {
    req.check();
    return { entryId: '42', summarized: 3, model: 'openai/gpt-5-mini' };
  });
  let active = true;
  const cleanups: Array<() => unknown> = [];
  const namespace = createAutocompactNamespace({ snapshot, mutate, compactActiveTool }, 'local', () => active);
  const api = namespace.bind({
    sessionId: 'local',
    caller: 'main',
    toolCallId: 'call_1',
    signal: new AbortController().signal,
    onDispose(fn) {
      cleanups.push(fn);
    },
    ...overrides,
  }) as Record<
    'status' | 'list' | 'read' | 'anchors' | 'anchor' | 'unanchor' | 'compact',
    (...args: unknown[]) => Promise<unknown>
  >;
  return {
    namespace,
    api,
    budget,
    snapshot,
    mutate,
    compactActiveTool,
    dispose: () => cleanups.forEach((fn) => fn()),
    withdraw: () => {
      active = false;
    },
  };
}

describe('autocompact namespace', () => {
  it('recovers branch notes without artifacts and returns detached bounded previews', async () => {
    const { api, budget } = setup({ caller: 'child' });
    expect(Object.getPrototypeOf(api)).toBeNull();
    const status = await api.status();
    expect(status).toMatchObject({ cycle: 1, phase: 'idle', latest: { entryId: 'n' }, budget });
    expect(status).not.toHaveProperty('latest.body');
    budget.truncated.length = 0;
    expect(status).toMatchObject({ budget: { truncated: ['m'] } });
    expect(await api.list({ query: 'migration' })).toMatchObject({ items: [{ entryId: 'n' }] });
    expect(await api.read({ entryId: 'n', limit: 3 })).toMatchObject({ body: 'Mig', nextOffset: 3 });
    expect(await api.anchors()).not.toHaveProperty('candidates');
    expect(await api.anchors({ includeCandidates: true })).toMatchObject({
      active: [],
      candidates: [{ entryId: 'm', text: 'a'.repeat(512), truncated: true }],
    });
    await expect(api.read({ entryId: 'foreign' })).rejects.toThrow(/active branch/);
  });
  it.each(['child', undefined] as const)('denies writes by %s', async (caller) => {
    const { api, mutate } = setup({ caller });
    for (const action of ['anchor', 'unanchor'] as const)
      await expect(api[action]({ entryId: 'm' })).rejects.toMatchObject({ code: 'gate/subagent_refused' });
    expect(mutate).not.toHaveBeenCalled();
  });
  it('passes a live authorization check into each queued write', async () => {
    const { api, mutate, withdraw } = setup();
    for (const action of ['anchor', 'unanchor'] as const) {
      expect(await api[action]({ entryId: 'm' })).toEqual({ changed: true, entryId: 'm' });
      expect(mutate).toHaveBeenCalledWith(action, 'm', expect.any(Function));
    }
    withdraw();
    expect(mutate.mock.calls[0]![2]).toThrow(/available/);
  });
  it('rejects cross-session, malformed and path inputs', async () => {
    await expect(setup({ sessionId: 'foreign' }).api.list()).rejects.toThrow(/session/);
    const notes: string[] = [];
    const { api } = setup({ note: (message) => notes.push(message) });
    await expect(api.list({ kind: 'fake' })).rejects.toMatchObject({ code: 'member/invalid_args' });
    await expect(api.list([])).rejects.toMatchObject({ code: 'member/invalid_args' });
    await expect(api.anchors({ limit: 0 })).rejects.toMatchObject({ code: 'member/invalid_args' });
    await expect(api.anchor({ entryId: '../m' })).rejects.toMatchObject({ code: 'member/invalid_args' });
    expect(notes).toEqual([]);
    // Trivial slips are fixed with a note instead of failing the call.
    await expect(api.status({})).resolves.toMatchObject({ cycle: 1 });
    await expect(api.list({ sessionId: 'other' })).resolves.toBeDefined();
    await expect(api.anchors({ includeCandidates: true, limit: 51 })).resolves.toBeDefined();
    await expect(api.read({ entryId: 'n', path: 'file' })).resolves.toMatchObject({ entryId: 'n' });
    expect(notes.join('\n')).toMatch(/status takes no arguments/);
    expect(notes.join('\n')).toMatch(/ignored unexpected field\(s\): sessionId/);
    expect(notes.join('\n')).toMatch(/used limit 50 instead of 51/);
    expect(notes.join('\n')).toMatch(/ignored unexpected field\(s\): path/);
  });
  it('honors both abort signals and disposal during reads', async () => {
    for (const key of ['operationSignal', 'signal'])
      await expect(setup({ [key]: AbortSignal.abort() }).api.status()).rejects.toThrow();
    const { api, dispose } = setup();
    const pending = api.status();
    dispose();
    await expect(pending).rejects.toThrow(/available/);
  });
  it('declares compact member access as main caller and session effect', () => {
    const { namespace } = setup();
    expect(namespace.access?.members?.compact).toEqual({ caller: 'main', effect: 'session' });
  });
  it.each(['child', undefined] as const)('denies compact by %s', async (caller) => {
    const { api, compactActiveTool } = setup({ caller });
    await expect(api.compact()).rejects.toMatchObject({ code: 'gate/subagent_refused' });
    expect(compactActiveTool).not.toHaveBeenCalled();
  });
  it('denies compact in background or without toolCallId and validates args before host calls', async () => {
    const bg = setup({ background: true });
    await expect(bg.api.compact()).rejects.toMatchObject({ code: 'gate/background_refused' });
    expect(bg.compactActiveTool).not.toHaveBeenCalled();

    const noCall = setup({ toolCallId: undefined });
    await expect(noCall.api.compact()).rejects.toMatchObject({
      code: 'member/capability_unavailable',
      message: expect.stringMatching(/toolCallId/i),
    });
    expect(noCall.compactActiveTool).not.toHaveBeenCalled();

    const invalid = setup();
    const invalidArgs = { code: 'member/invalid_args' };
    await expect(invalid.api.compact({ context: { dropIds: ['01'] } })).rejects.toMatchObject(invalidArgs);
    await expect(invalid.api.compact({ context: { dropIds: ['1'], selectIds: ['2'] } })).rejects.toMatchObject(
      invalidArgs,
    );
    await expect(invalid.api.compact('focus')).rejects.toMatchObject(invalidArgs);
    expect(invalid.compactActiveTool).not.toHaveBeenCalled();

    const notes: string[] = [];
    const lenient = setup({ note: (message) => notes.push(message) });
    await expect(lenient.api.compact({ cut: 5 })).resolves.toMatchObject({ entryId: '42' });
    expect(lenient.compactActiveTool).toHaveBeenCalledWith(expect.not.objectContaining({ cut: 5 }));
    expect(notes.join('\n')).toMatch(/ignored unexpected option\(s\): cut/);
  });
  it('holds foreground past 60s and releases on success, error, and abort', async () => {
    vi.useFakeTimers();
    try {
      let held = 0;
      const release = vi.fn(() => {
        held -= 1;
      });
      const holdForeground = vi.fn(() => {
        held += 1;
        return release;
      });
      let resolveCompact!: (value: { entryId: string; summarized: number; model: string }) => void;
      const s = setup({ holdForeground });
      s.compactActiveTool.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCompact = resolve;
          }),
      );
      const pending = s.api.compact({ prompt: 'Focus on API', context: { dropIds: ['2'] } });
      expect(holdForeground).toHaveBeenCalledTimes(1);
      expect(held).toBe(1);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(held).toBe(1);
      resolveCompact({ entryId: '99', summarized: 4, model: 'openai/gpt-5-mini' });
      expect(await pending).toEqual({ entryId: '99', summarized: 4, model: 'openai/gpt-5-mini' });
      expect(held).toBe(0);
      expect(release).toHaveBeenCalledTimes(1);

      // Releases on error
      s.compactActiveTool.mockRejectedValueOnce(new Error('aux failed'));
      await expect(s.api.compact()).rejects.toThrow(/aux failed/);
      expect(held).toBe(0);
      expect(release).toHaveBeenCalledTimes(2);

      // Releases on abort
      const ac = new AbortController();
      const aborted = setup({ holdForeground, signal: ac.signal });
      aborted.compactActiveTool.mockImplementationOnce(async (req: { signal?: AbortSignal }) => {
        ac.abort();
        req.signal?.throwIfAborted();
        return { entryId: 'x', summarized: 1, model: 'm' };
      });
      await expect(aborted.api.compact()).rejects.toThrow();
      expect(held).toBe(0);
      expect(release).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
