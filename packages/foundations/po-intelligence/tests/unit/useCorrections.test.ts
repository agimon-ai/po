import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useAssistantPage, useCorrections, WAITING_MS } from '../../src/extensions/(frontend)/_lib/useObjectives';
import type { PageCorrection, PageDocument } from '../../src/types/objectivesPage';

// Ordered slots stand in for React: state is kept, and an effect runs again only when its inputs change.
const slots: Array<{ value?: unknown; deps?: readonly unknown[]; stop?: (() => void) | undefined }> = [];
let next = 0;
const changed = (slot: (typeof slots)[number], deps: readonly unknown[]) =>
  !slot.deps || deps.some((value, index) => value !== slot.deps![index]);
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const slot = (slots[next++] ??= { value: initial });
    return [
      slot.value,
      (value: unknown) => {
        slot.value = typeof value === 'function' ? (value as (before: unknown) => unknown)(slot.value) : value;
      },
    ];
  },
  useCallback: (callback: unknown, deps: readonly unknown[]) => {
    const slot = (slots[next++] ??= {});
    if (changed(slot, deps)) Object.assign(slot, { value: callback, deps });
    return slot.value;
  },
  useEffect: (effect: () => (() => void) | undefined, deps: readonly unknown[]) => {
    const slot = (slots[next++] ??= {});
    if (!changed(slot, deps)) return;
    slot.stop?.();
    Object.assign(slot, { deps, stop: effect() });
  },
}));

const asked: PageCorrection = { correctionId: 'c1', version: 1, text: 'Show what is left.', writtenAt: 1 };
const answered = { ...asked, answer: { text: 'Fixed.', at: 2, tenure: 1 } };
const page = (corrections: readonly PageCorrection[], version = 1) =>
  ({ positionId: 'rep', viewId: 'week', title: 'Week', version, document: '', corrections, positions: [] }) as never;

const view = vi.fn();
const client = { view } as never;
const where = { positionId: 'rep', viewId: 'week', theme: 'light' as const };
function render() {
  next = 0;
  const { loaded, refresh } = useAssistantPage(client, where);
  const shown = loaded.state === 'ready' ? loaded.data : (page([]) as PageDocument);
  return { loaded, ...useCorrections(client, shown, refresh) };
}
const pass = async () => {
  await vi.advanceTimersByTimeAsync(WAITING_MS);
  return render();
};

beforeEach(() => {
  vi.useFakeTimers();
  slots.length = 0;
  view.mockReset();
});
afterEach(() => {
  for (const { stop } of slots) stop?.();
  vi.useRealTimers();
});

it('shows the answer and the new page while the owner watches, then stops asking', async () => {
  view.mockResolvedValue({ ok: true, data: page([asked]) });
  render();
  await vi.advanceTimersByTimeAsync(0);
  expect(render().corrections).toEqual([asked]);
  view.mockResolvedValue({ ok: true, data: page([answered], 2) });
  expect(await pass()).toMatchObject({ corrections: [answered], loaded: { data: { version: 2 } } });
  await pass();
  await pass();
  expect(view).toHaveBeenCalledTimes(2);
});

it('keeps the page and the draft when a refresh fails, and waits while words are being written', async () => {
  view.mockResolvedValue({ ok: true, data: page([asked]) });
  render();
  await vi.advanceTimersByTimeAsync(0);
  render();
  view.mockResolvedValueOnce({ ok: false }).mockRejectedValueOnce(new Error('offline'));
  expect(await pass()).toMatchObject({ corrections: [asked], loaded: { state: 'ready' } });
  expect(await pass()).toMatchObject({ corrections: [asked], loaded: { state: 'ready' } });
  render().write('Also');
  render();
  await pass();
  expect(render().text).toBe('Also');
  expect(view).toHaveBeenCalledTimes(3);
});
