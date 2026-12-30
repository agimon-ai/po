import type { PoCodemodeCall, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { expect, it, vi } from 'vitest';

import { createWakeNamespace, scheduleSelfWake } from '../../../src/services/wakeNamespace';
import type { WakePlanner } from '../../../src/services/wakeNamespace/type';

const AT = Date.UTC(2026, 0, 1);

function setup(trustedAssistant = true) {
  const plan = vi.fn<WakePlanner>(async (delayMs) =>
    trustedAssistant ? { at: AT + delayMs, written: true } : undefined,
  );
  const calls: PoCodemodeCall[] = [];
  const cleanups: (() => void | Promise<void>)[] = [];
  const bind = (patch: Partial<PoCodemodeRun> = {}) =>
    createWakeNamespace({ sessionId: 's1', plan, now: vi.fn().mockReturnValueOnce(10).mockReturnValue(17) }).bind({
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: (cleanup) => void cleanups.push(cleanup),
      record: (call) => void calls.push(call),
      ...patch,
    }) as { schedule(input: unknown): Promise<{ scheduled: boolean; at: string }> };
  return { plan, calls, bind, end: () => Promise.all(cleanups.map(async (cleanup) => cleanup())) };
}

it('plans a trimmed agent wake and records the receipt', async () => {
  const { plan, calls, bind } = setup();
  const value = await bind().schedule({ inMinutes: 5, prompt: '  check the build  ' });
  expect(plan).toHaveBeenCalledWith(300_000, 'check the build', 'agent');
  const direct = await scheduleSelfWake(plan, { inMinutes: 5, prompt: 'check the build' });
  expect(value).toEqual(direct.details);
  expect(value).toEqual({ scheduled: true, at: new Date(AT + 300_000).toISOString() });
  expect(calls[0]).toMatchObject({ tool: 'wake.schedule', ok: true, ms: 7, result: direct });
});

it.each([
  { inMinutes: 4, prompt: 'x' },
  { inMinutes: 10_081, prompt: 'x' },
  { inMinutes: 5.5, prompt: 'x' },
  { inMinutes: 5, prompt: '' },
  { inMinutes: 5, prompt: 'x'.repeat(4001) },
  { inMinutes: 5, prompt: 'x', extra: true },
  { inMinutes: 5, prompt: '   ' },
])('refuses %o without planning', async (input) => {
  const { plan, calls, bind } = setup();
  await expect(bind().schedule(input)).rejects.toThrow();
  expect(plan).not.toHaveBeenCalled();
  expect(calls[0]).toMatchObject({ ok: false });
});

it('accepts both bounds', async () => {
  const { plan } = setup();
  await scheduleSelfWake(plan, { inMinutes: 10_080, prompt: 'x'.repeat(4000) });
  expect(plan).toHaveBeenCalledWith(10_080 * 60_000, 'x'.repeat(4000), 'agent');
});

it('refuses a session that is not a live assistant', async () => {
  const { bind } = setup(false);
  await expect(bind().schedule({ inMinutes: 5, prompt: 'x' })).rejects.toThrow('Only a trusted assistant session');
});

it('refuses subagents, other sessions, aborted and ended runs', async () => {
  const { plan, bind, end } = setup();
  await expect(bind({ caller: 'child' }).schedule({ inMinutes: 5, prompt: 'x' })).rejects.toThrow('main agent');
  expect(() => bind({ sessionId: 's2' })).toThrow('another session');
  const aborted = new AbortController();
  aborted.abort(new Error('stopped'));
  await expect(bind({ signal: aborted.signal }).schedule({ inMinutes: 5, prompt: 'x' })).rejects.toThrow('stopped');
  const ended = bind();
  await end();
  await expect(ended.schedule({ inMinutes: 5, prompt: 'x' })).rejects.toThrow('has ended');
  expect(plan).not.toHaveBeenCalled();
});
