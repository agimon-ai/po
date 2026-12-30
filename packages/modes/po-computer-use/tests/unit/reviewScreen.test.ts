import type { ComputerControlResult, ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';
import { afterEach, expect, it, vi } from 'vitest';

import { ComputerControl } from '../../src/services/computerUseServer/control';
import { reviewScreen } from '../../src/services/computerUseServer/reviewScreen';

it.each(['main', 'fast'] as const)('switching away from %s cannot lose a receipt or reuse an earlier read', (mode) => {
  const control = new ComputerControl();
  const next = mode === 'main' ? 'fast' : 'main';
  const original = control.bind(mode, 'grant');
  const stale = control.capture();
  const id = control.begin(original)!;
  const switched = control.bind(next, 'grant');
  expect(control.current(original)).toBe(false);
  const early = control.capture();
  control.received(id + 1, 'notSent');
  expect(control.begin(switched)).toBeUndefined();
  control.received(id, 'sent');
  early();
  stale();
  expect(control.begin(switched)).toBeUndefined();
  control.capture()();
  expect(control.begin(original)).toBeUndefined();
  const following = control.begin(switched)!;
  expect(following).toBe(id + 1);
  control.received(id, 'sent');
  control.received(following, 'unknown');
  const after = control.bind(next, 'grant');
  expect(control.begin(after)).toBeUndefined();
  control.capture()();
  expect(control.begin(after)).toBe(following + 1);
});

const field = {
  role: 'AXTextField',
  ref: 'w.2@ab',
  label: 'Search',
  value: 'draft',
  actions: ['set_value', 'type'],
  enabled: true,
};
const initial = { snapshotId: 'old', runId: '1', elements: [field, { ref: 'w.1@cd', label: 'Clock', value: '1' }] };
const edit = { kind: 'set_value', elementRef: field.ref, snapshotId: 'old', value: 'new' };
function fixture(extra: Partial<Parameters<typeof reviewScreen>[0]> = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const intent = new AbortController();
  let revision = 0;
  let active = true;
  const warn = vi.fn();
  const read = vi.fn(async (): Promise<ComputerControlScreen | undefined> => initial);
  const dispatch = vi.fn(
    async (_action: Record<string, unknown>, current: () => boolean): Promise<ComputerControlResult> => {
      expect(current()).toBe(true);
      revision++;
      return { text: 'ok' };
    },
  );
  const review = reviewScreen({
    logger: { warn },
    initial,
    actor: 'fast',
    signal: new AbortController().signal,
    intent: intent.signal,
    active: () => active,
    revision,
    readRevision: () => revision,
    read,
    dispatch,
    ...extra,
  });
  return {
    review,
    warn,
    intent,
    read,
    dispatch,
    intervene: () => revision++,
    revoke: () => {
      active = false;
    },
  };
}
afterEach(() => vi.useRealTimers());

it.each([undefined, ['w.1@cd'], [field.ref]])(
  'checks initial dependencies even before the first sample: %j',
  async (refs) => {
    const f = fixture();
    f.read.mockResolvedValue({ ...initial, elements: [field, { ...initial.elements[1]!, value: '2' }] });
    await f.review.commitCandidate!(edit, { refs });
    expect(f.dispatch).toHaveBeenCalledTimes(refs?.[0] === field.ref ? 1 : 0);
    await f.review.close();
  },
);

it('checks a terminal answer against its actual sample, not an arbitrary screen or the initial view', async () => {
  const f = fixture();
  let sample: ComputerControlScreen | undefined;
  f.review.onSample!((s) => {
    sample = s;
  });
  f.read.mockResolvedValue({ ...initial, elements: [field, { ...initial.elements[1]!, value: '2' }] });
  await vi.advanceTimersByTimeAsync(360);
  expect(await f.review.current()).toBe(false);
  expect(await f.review.current(structuredClone(sample))).toBe(false);
  expect(await f.review.current(sample)).toBe(true);
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});
it.each(['current', 'foreign', 'changed', 'aba', 'independent'])(
  'rechecks %s sample dependencies under the original writer',
  async (mode) => {
    const f = fixture();
    let source: ComputerControlScreen | undefined;
    f.review.onSample!((frame) => {
      source ??= frame;
    });
    const next = { ...initial, snapshotId: 'next', elements: [field, { ...initial.elements[1]!, value: '2' }] };
    f.read.mockResolvedValue(next);
    await vi.advanceTimersByTimeAsync(360);
    expect(source).toBeDefined();
    if (mode === 'aba') {
      f.read.mockResolvedValueOnce(initial);
      await vi.advanceTimersByTimeAsync(350);
    }
    if (mode === 'changed' || mode === 'independent') f.read.mockResolvedValue(initial);
    const receipt = await f.review.commitCandidate!(edit, {
      screen: mode === 'foreign' ? structuredClone(source!) : source!,
      refs: mode === 'independent' ? [field.ref] : undefined,
    });
    if (mode === 'current' || mode === 'independent') expect(f.dispatch).toHaveBeenCalledOnce();
    else {
      expect(receipt.disposition).toBe('changed');
      expect(f.dispatch).not.toHaveBeenCalled();
    }
    await f.review.close();
  },
);
it('samples during reasoning, detects observed ABA and drains when closed', async () => {
  const f = fixture();
  f.read.mockResolvedValueOnce({ ...initial, elements: [{ ...field, value: 'human' }] });
  await vi.advanceTimersByTimeAsync(710);
  expect(f.read).toHaveBeenCalledTimes(2);
  expect((await f.review.commit(edit)).disposition).toBe('changed');
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
  expect(vi.getTimerCount()).toBe(0);
});
it.each(['edit', 'modal', 'gone', 'duplicate', 'unknown', 'agent', 'revoked', 'intent', 'grant'])(
  'does not dispatch over %s drift',
  async (reason) => {
    const f = fixture();
    if (reason === 'edit') f.read.mockResolvedValue({ ...initial, elements: [{ ...field, value: 'human' }] });
    if (reason === 'modal') f.read.mockResolvedValue({ ...initial, elements: [field, { ref: 'x', role: 'AXDialog' }] });
    if (reason === 'gone') f.read.mockResolvedValue({ ...initial, elements: [] });
    if (reason === 'duplicate') f.read.mockResolvedValue({ ...initial, elements: [field, field] });
    if (reason === 'unknown') f.read.mockResolvedValue(undefined);
    if (reason === 'agent') f.intervene();
    if (reason === 'revoked') f.revoke();
    if (reason === 'intent')
      f.read.mockImplementation(async () => {
        f.intent.abort();
        return initial;
      });
    if (reason === 'grant') f.read.mockResolvedValue({ ...initial, runId: '2' });
    expect((await f.review.commit(edit)).disposition).toBe('changed');
    expect(f.dispatch).not.toHaveBeenCalled();
    await f.review.close();
  },
);
it('reports a failed screen read without exposing field contents or dispatching', async () => {
  const f = fixture();
  f.read.mockRejectedValueOnce(new TypeError('private field contents'));
  const result = await f.review.commit(edit);
  expect(result.disposition).toBe('changed');
  expect(result.text).toContain('could not be read');
  expect(f.warn).toHaveBeenCalledExactlyOnceWith('Could not read the screen during action review.', 'TypeError');
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});
it('launch does not depend on an unrelated button, but still respects a modal', async () => {
  for (const role of ['AXButton', 'AXDialog']) {
    const f = fixture();
    f.read.mockResolvedValue({
      ...initial,
      elements: [...initial.elements, { ref: 'other.4@x', role, actions: ['press'] }],
    });
    await f.review.commitCandidate!({ kind: 'launch', app: 'Browser' }, {});
    expect(f.dispatch).toHaveBeenCalledTimes(role === 'AXButton' ? 1 : 0);
    await f.review.close();
  }
});

it('rebases past unrelated animation, checks the prediction and never replays a dispatch', async () => {
  const f = fixture();
  f.read
    .mockResolvedValueOnce({ ...initial, snapshotId: 'fresh', elements: [field, { ref: 'w.1@cd', value: '2' }] })
    .mockResolvedValue({ ...initial, elements: [{ ...field, value: 'new' }] });
  expect(await f.review.commit(edit)).toEqual({ text: 'ok' });
  expect(f.dispatch).toHaveBeenCalledWith({ ...edit, snapshotId: 'fresh' }, expect.anything());
  expect((await f.review.commit(edit)).disposition).toBe('duplicate');
  expect(f.dispatch).toHaveBeenCalledOnce();
  await f.review.close();
});
it('does not claim another writer’s edit or send a replacement', async () => {
  const f = fixture();
  f.read.mockResolvedValue({ ...initial, elements: [{ ...field, value: 'new' }] });
  expect((await f.review.commit(edit)).disposition).toBe('satisfied');
  expect(await f.review.current()).toBe(false);
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});
it('stops on an uncertain result and rejects fabricated references before dispatch', async () => {
  const f = fixture();
  expect(await f.review.commit({ ...edit, elementRef: 'w.2' })).toMatchObject({
    disposition: 'invalid',
    text: expect.stringContaining('Locate it again by label and role'),
  });
  expect((await f.review.commit(edit)).disposition).toBe('unknown');
  await f.review.commit(edit);
  expect(f.dispatch).toHaveBeenCalledOnce();
  await f.review.close();
});

it.each(['unknown focus', 'lost focus', 'nonempty', 'changed label', 'truncated'])(
  'fences an insertion with %s',
  async (caseName) => {
    const area = {
      ...field,
      role: 'AXTextArea',
      label: 'Message in session: test',
      value: caseName === 'nonempty' ? 'keep' : '',
      focused: caseName === 'unknown focus' ? undefined : true,
    };
    const f = fixture({ initial: { ...initial, elements: [area] } });
    f.read.mockResolvedValue({
      ...initial,
      elements: [
        {
          ...area,
          ...(caseName === 'lost focus' ? { focused: false } : {}),
          ...(caseName === 'changed label' ? { label: 'Message in session: test1' } : {}),
        },
      ],
    });
    const result = await f.review.commit({
      kind: 'type',
      elementRef: field.ref,
      snapshotId: initial.snapshotId,
      text: caseName === 'truncated' ? 'a'.repeat(2048) : 'draft',
    });
    expect(['invalid', 'changed']).toContain(result.disposition);
    expect(f.dispatch).not.toHaveBeenCalled();
    await f.review.close();
  },
);

it('requires a full same-recipient readback after a focused insertion even with a successful receipt', async () => {
  const area = { ...field, focused: true, value: '' };
  const before = { ...initial, elements: [area] };
  const f = fixture({ initial: before, retain: vi.fn() });
  f.read
    .mockResolvedValueOnce(before)
    .mockResolvedValue({ ...before, elements: [{ ...area, value: 'draft', focused: false }] });
  const action = { kind: 'type', elementRef: field.ref, snapshotId: initial.snapshotId, text: 'draft' };
  expect((await f.review.commit(action)).disposition).toBe('unknown');
  await f.review.commit(action);
  expect(f.dispatch).toHaveBeenCalledOnce();
  await f.review.close();
});

const updated = { ...initial, snapshotId: 'new', elements: [{ ...field, value: 'new' }] };
it('interrupts planning on a real edit but not incidental text, and only offers the sample once', async () => {
  const onChange = vi.fn();
  const retain = vi.fn();
  const f = fixture({ onChange, retain });
  f.read
    .mockResolvedValueOnce({ ...initial, elements: [field, { ref: 'w.1@cd', label: 'Clock', value: '2' }] })
    .mockResolvedValue(updated);
  await vi.advanceTimersByTimeAsync(350);
  expect(onChange).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1200);
  expect(onChange).toHaveBeenCalledExactlyOnceWith('edit', updated);
  expect(retain).toHaveBeenCalledExactlyOnceWith(updated, 0);
  expect(await f.review.commit(edit)).toMatchObject({ disposition: 'changed', preserveEdits: true });
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});
it('publishes detached advisory samples only from the existing poll, never writes or the validation read', async () => {
  const retain = vi.fn();
  const f = fixture({ retain });
  const sample = vi.fn();
  const unsubscribe = f.review.onSample!(sample);
  await vi.advanceTimersByTimeAsync(350);
  expect(f.read).toHaveBeenCalledOnce();
  expect(sample).toHaveBeenCalledExactlyOnceWith(initial);
  expect(sample.mock.calls[0]![0]).not.toBe(initial);
  expect(retain).not.toHaveBeenCalled();
  expect(await f.review.current()).toBe(true);
  expect(sample).toHaveBeenCalledOnce();
  unsubscribe();
  await vi.advanceTimersByTimeAsync(350);
  expect(sample).toHaveBeenCalledOnce();
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});
it('warns before the model returns if a modal replaces the form, not an edit or a failure', async () => {
  const onChange = vi.fn();
  const f = fixture({ onChange });
  f.read.mockResolvedValueOnce({ ...initial, elements: [{ ref: 'dialog', role: 'AXSheet' }] });
  await vi.advanceTimersByTimeAsync(350);
  expect(onChange).toHaveBeenCalledExactlyOnceWith('context', undefined);
  const result = await f.review.commit(edit);
  expect(result.disposition).toBe('changed');
  expect(result.failed).toBeUndefined();
  expect(result.preserveEdits).toBeUndefined();
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});
it('distinguishes a pre-dispatch refusal from a missing receipt without interpreting error text', async () => {
  const f = fixture();
  const text = 'The window no longer has focus. Check the active window.';
  f.dispatch.mockResolvedValueOnce({ failed: true, text });
  expect(await f.review.commit(edit)).toMatchObject({ disposition: 'invalid', failed: true, text });
  await f.review.close();
});

it('a stale rejection is a warning with a new observation, not an uncertain write', async () => {
  const f = fixture({ staleRevision: () => 1, retain: vi.fn() });
  f.dispatch.mockImplementationOnce(async () => {
    f.intervene();
    return { failed: true, text: 'stale' };
  });
  f.read.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...initial, snapshotId: 'after' });
  const result = await f.review.commit(edit);
  expect(result.disposition).toBe('changed');
  expect(result.text).toContain('Locate the control on a fresh screen');
  expect(result.failed).toBeUndefined();
  expect(result.screen?.snapshotId).toBe('after');
  expect(result.preserveEdits).toBeUndefined();
  expect(f.dispatch).toHaveBeenCalledOnce();
  await f.review.close();
});
it.each(['failed', 'threw', 'success'])(
  'observes a delayed field update after %s, never dispatching the edit twice',
  async (mode) => {
    const retain = vi.fn();
    const f = fixture({ retain });
    f.dispatch.mockImplementationOnce(async () => {
      f.intervene();
      if (mode === 'threw') throw Error('lost reply');
      return mode === 'failed' ? { failed: true, text: 'missing' } : { text: 'ok' };
    });
    f.read.mockResolvedValueOnce(initial).mockResolvedValueOnce(initial).mockResolvedValue(updated);
    const result = await f.review.commit(edit);
    if (mode === 'threw')
      expect(f.warn).toHaveBeenCalledExactlyOnceWith('Desktop did not return an action receipt.', 'Error');
    else expect(f.warn).not.toHaveBeenCalled();
    expect(result.screen).toEqual(updated);
    expect(result.failed).toBeUndefined();
    expect(result.disposition).toBe(mode === 'success' ? undefined : 'satisfied');
    expect(retain).toHaveBeenCalledExactlyOnceWith(updated, 1);
    expect(f.read).toHaveBeenCalledTimes(3);
    expect((await f.review.commit(edit)).disposition).toBe('duplicate');
    expect(f.dispatch).toHaveBeenCalledOnce();
    await f.review.close();
  },
);
it.each(['revoke', 'intent', 'human', 'missing', 'identity', 'window', 'another writer', 'masked'])(
  'does not infer success or replay after %s',
  async (reason) => {
    const f = fixture({ nativeValueCheck: reason === 'masked', retain: vi.fn() });
    f.dispatch.mockImplementationOnce(async () => {
      f.intervene();
      if (reason === 'revoke') f.revoke();
      if (reason === 'intent') f.intent.abort();
      if (reason === 'another writer') f.intervene();
      return { failed: true, text: 'missing' };
    });
    f.read.mockResolvedValueOnce(initial).mockResolvedValue(updated);
    if (reason === 'missing') f.read.mockResolvedValueOnce(undefined);
    if (reason === 'human') f.read.mockResolvedValueOnce({ ...updated, elements: [{ ...field, value: 'other' }] });
    if (reason === 'identity')
      f.read.mockResolvedValueOnce({ ...updated, elements: [{ ...field, label: 'Other', value: 'new' }] });
    if (reason === 'window') f.read.mockResolvedValueOnce({ ...updated, windowTitle: 'Other' });
    const result = await f.review.commit(edit);
    expect(result.disposition).toBe('unknown');
    expect(f.read).toHaveBeenCalledTimes(['revoke', 'intent', 'another writer'].includes(reason) ? 1 : 2);
    await f.review.commit(edit);
    expect(f.dispatch).toHaveBeenCalledOnce();
    await f.review.close();
  },
);
it('prevents submission when someone edited another field during final validation', async () => {
  const button = { ref: 'save', role: 'AXButton', actions: ['press'], enabled: true };
  const f = fixture({ initial: { ...initial, elements: [field, button] } });
  f.read.mockResolvedValue({ ...updated, elements: [...updated.elements, button] });
  expect(await f.review.commit({ ...edit, kind: 'press', elementRef: 'save' })).toMatchObject({
    disposition: 'changed',
    preserveEdits: true,
  });
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});
it('keeps a final dispatch fence even when an earlier sample is in flight', async () => {
  const f = fixture({ onChange: vi.fn() });
  let done!: (s: ComputerControlScreen) => void;
  f.read
    .mockReturnValueOnce(
      new Promise((resolve) => {
        done = resolve;
      }),
    )
    .mockResolvedValueOnce({ ...initial, windowTitle: 'changed' });
  await vi.advanceTimersByTimeAsync(350);
  const commit = f.review.commit(edit);
  done(initial);
  expect((await commit).disposition).toBe('changed');
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});

it('refuses forged or stale fullscreen state and never dispatches on a changed window', async () => {
  const node = {
    ref: 'win',
    role: 'AXWindow',
    label: 'Calendar',
    enabled: true,
    fullscreen: false,
    actions: ['enter_fullscreen'],
  };
  const frame = { ...initial, elements: [node] };
  const action = { kind: 'enter_fullscreen', snapshotId: 'old', elementRef: 'win' };
  for (const invalid of [
    { enabled: false },
    { secure: true },
    { fullscreen: true },
    { fullscreen: undefined },
    { role: 'AXButton' },
    { actions: [] },
  ]) {
    const f = fixture({ initial: { ...frame, elements: [{ ...node, ...invalid }] } });
    expect(await f.review.commit(action)).toMatchObject({ disposition: 'invalid' });
    expect(f.dispatch).not.toHaveBeenCalled();
    await f.review.close();
  }
  const f = fixture({ initial: frame });
  f.read.mockResolvedValue({ ...frame, elements: [{ ...node, fullscreen: true }] });
  expect(await f.review.commit(action)).toMatchObject({ disposition: 'changed' });
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});

const inputField = { ...field, secure: false, focused: true, actions: ['key_press'] };
const inputScreen = { ...initial, bundleId: 'org.example.editor', elements: [inputField] };
const pressKey = { kind: 'key_press', key: 'Enter', snapshotId: 'old', elementRef: field.ref, text: field.value };

it('presses Enter once with the final snapshot, never as a satisfied value', async () => {
  const f = fixture({ initial: inputScreen });
  f.read.mockResolvedValue({ ...inputScreen, snapshotId: 'new' });
  expect(await f.review.commit(pressKey)).toEqual({ text: 'ok' });
  expect(f.dispatch).toHaveBeenCalledWith({ ...pressKey, snapshotId: 'new' }, expect.any(Function));
  await f.review.commit(pressKey);
  expect(f.dispatch).toHaveBeenCalledTimes(1);
  await f.review.close();
});

it('does not infer a key receipt from an unchanged input', async () => {
  const f = fixture({ initial: inputScreen });
  f.read.mockResolvedValue(inputScreen);
  f.dispatch.mockImplementationOnce(async () => {
    f.intervene();
    throw Object.assign(new Error('private input'), { name: 'private window title' });
  });
  expect((await f.review.commit(pressKey)).disposition).toBe('unknown');
  expect(f.warn).toHaveBeenCalledExactlyOnceWith('Desktop did not return an action receipt.', 'Error');
  await f.review.commit(pressKey);
  expect(f.dispatch).toHaveBeenCalledTimes(1);
  await f.review.close();
});

it('requires a focused input at planning and dispatch', async () => {
  for (const screen of [
    { ...inputScreen, elements: [inputField, { ...inputField, ref: 'other' }] },
    ...[
      { role: 'AXButton' },
      { enabled: false },
      { focused: false },
      { secure: true },
      { actions: ['type'] },
      { value: 'Draft' },
    ].map((change) => ({ ...inputScreen, elements: [{ ...inputField, ...change }] })),
  ]) {
    for (const before of [true, false]) {
      const f = fixture({ initial: before ? screen : inputScreen });
      f.read.mockResolvedValue(before ? inputScreen : screen);
      expect((await f.review.commit(pressKey)).disposition).toBe(before ? 'invalid' : 'changed');
      expect(f.dispatch).not.toHaveBeenCalled();
      await f.review.close();
    }
  }
});

it.each(['Tab', 'Escape'])('allows %s without a text assertion', async (key) => {
  const f = fixture({ initial: inputScreen });
  f.read.mockResolvedValue(inputScreen);
  const action = { kind: 'key_press', key, elementRef: field.ref, snapshotId: 'old' };
  expect(await f.review.commit(action)).toEqual({ text: 'ok' });
  expect(f.dispatch).toHaveBeenCalledWith(action, expect.any(Function));
  await f.review.close();
});

const omnibox = { ...field, ref: '5869-0.1.2@aa', label: 'Address and search bar', value: '', focused: false };
const query = { kind: 'set_value', elementRef: omnibox.ref, snapshotId: 'old', value: 'red fox' };

it.each([true, false])('confirms typing when suggestions renumber the windows, second window: %s', async (second) => {
  const before = { ...initial, elements: [{ ref: '5869-0@w', role: 'AXWindow', label: 'Chrome: New Tab' }, omnibox] };
  const f = fixture({ initial: before, retain: vi.fn() });
  f.read.mockResolvedValueOnce(before).mockResolvedValue({
    ...before,
    snapshotId: 'typed',
    elements: [
      { ref: '5869-0@p', role: 'AXWindow', label: 'Chrome: suggestions' },
      { ref: '5869-1@w', role: 'AXWindow', label: 'Chrome: New Tab' },
      { ...omnibox, ref: '5869-1.1.2@aa', value: 'red fox', focused: true },
      ...(second ? [{ ...omnibox, ref: '5869-2.1.2@bb', value: 'other window' }] : []),
    ],
  });
  const result = await f.review.commit(query);
  expect(result.disposition).toBeUndefined();
  expect(result.screen?.snapshotId).toBe('typed');
  expect(f.dispatch).toHaveBeenCalledOnce();
  await f.review.close();
});

it.each(['another process', 'another path', 'other text', 'new grant'])(
  'does not confirm typing in %s',
  async (name) => {
    const before = { ...initial, elements: [omnibox] };
    const f = fixture({ initial: before });
    f.read.mockResolvedValueOnce(before).mockResolvedValue({
      ...before,
      runId: name === 'new grant' ? '2' : before.runId,
      elements: [
        {
          ...omnibox,
          ref: name === 'another process' ? '99-1.1.2@aa' : name === 'another path' ? '5869-1.1.3@aa' : '5869-1.1.2@aa',
          value: name === 'other text' ? 'red foxes' : 'red fox',
        },
      ],
    });
    expect((await f.review.commit(query)).disposition).toBe('unknown');
    await f.review.close();
  },
);

function deferredSignal<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
it.each(['confirmed', 'interrupted', 'late'])('fences stale same-base sessions across %s writes', async (mode) => {
  const first = fixture({ actor: 'one', nativeValueCheck: true });
  const second = fixture({ actor: 'two', nativeValueCheck: true });
  const started = deferredSignal<void>();
  const release = deferredSignal<void>();
  first.dispatch.mockImplementationOnce(async () => {
    first.intervene();
    started.resolve();
    await release.promise;
    if (mode === 'interrupted') throw Error('lost receipt');
    return { text: 'ok' };
  });
  const writing = first.review.commit(edit);
  await started.promise;
  if (mode !== 'confirmed') first.intent.abort();
  const queued = second.review.commit({ ...edit, value: 'replacement' });
  await vi.advanceTimersByTimeAsync(1);
  expect(second.read).not.toHaveBeenCalled();
  release.resolve();
  expect((await writing).disposition).toBe(mode === 'interrupted' ? 'unknown' : undefined);
  expect(await queued).toMatchObject({ disposition: 'changed', preserveEdits: true });
  expect(second.dispatch).not.toHaveBeenCalled();
  const fresh = fixture({ nativeValueCheck: true });
  expect(await fresh.review.commit(edit)).toEqual({ text: 'ok' });
  await Promise.all([first.review.close(), second.review.close(), fresh.review.close()]);
});

it('reports an unexpected invocation failure without dispatching', async () => {
  const f = fixture({
    invocation: {
      async runExit() {
        throw new Error('private details');
      },
    },
  });
  expect((await f.review.commit(edit)).disposition).toBe('changed');
  expect(f.warn).toHaveBeenCalledExactlyOnceWith('Could not complete the desktop action review.', 'Error');
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.review.close();
});

it('validates after waiting and lets a cancelled waiter leave without taking the permit', async () => {
  const first = fixture();
  const waiting = fixture();
  const cancelled = fixture();
  const started = deferredSignal<void>();
  const release = deferredSignal<ComputerControlScreen>();
  first.read.mockImplementationOnce(() => {
    started.resolve();
    return release.promise;
  });
  const validating = first.review.commit(edit);
  await started.promise;
  const queued = waiting.review.commit(edit);
  const abandoned = cancelled.review.commit(edit);
  await vi.advanceTimersByTimeAsync(1);
  cancelled.intent.abort();
  expect((await abandoned).disposition).toBe('changed');
  expect(cancelled.warn).not.toHaveBeenCalled();
  expect(waiting.read).not.toHaveBeenCalled();
  waiting.read.mockResolvedValue({ ...initial, elements: [{ ...field, value: 'human' }] });
  release.resolve(updated);
  expect((await validating).disposition).toBe('satisfied');
  expect(await queued).toMatchObject({ disposition: 'changed', preserveEdits: true });
  expect(waiting.read).toHaveBeenCalledOnce();
  expect(waiting.dispatch).not.toHaveBeenCalled();
  await Promise.all([first.review.close(), waiting.review.close(), cancelled.review.close()]);
});

it('does not infer a receipt from a different mark at the same path', async () => {
  const f = fixture();
  f.read.mockResolvedValueOnce(initial).mockResolvedValue({
    ...initial,
    elements: [{ ...field, ref: 'w.2@other', value: edit.value }],
  });
  expect((await f.review.commit(edit)).disposition).toBe('unknown');
  await f.review.close();
});

it('joins pending and settled operations across snapshots but accepts an intentional successor', async () => {
  const operations = new ComputerControl().operations;
  const run = (snapshotId: string, operationId: string) => {
    const screen = { ...initial, snapshotId };
    const f = fixture({ operations, initial: screen, nativeValueCheck: true });
    f.read.mockResolvedValue(screen);
    const result = f.review.commitCandidate!({ ...edit, snapshotId }, { operationId });
    return { ...f, result };
  };
  const first = run('one', 'same');
  const pending = run('two', 'same');
  expect(await first.result).toEqual({ text: 'ok' });
  expect(await pending.result).toEqual({ text: 'ok' });
  const settled = run('three', 'same');
  expect(await settled.result).toEqual({ text: 'ok' });
  expect(pending.dispatch).not.toHaveBeenCalled();
  expect(settled.dispatch).not.toHaveBeenCalled();
  const next = run('four', 'next');
  expect(await next.result).toEqual({ text: 'ok' });
  expect(next.dispatch).toHaveBeenCalledOnce();
  for (const f of [first, pending, settled, next]) await f.review.close();
});

it('fences even different payloads until the original field and exact value are verified', async () => {
  const operations = new ComputerControl().operations;
  const first = fixture({ operations });
  expect(await first.review.commitCandidate!(edit, { operationId: 'a' })).toMatchObject({ disposition: 'unknown' });
  await first.review.close();
  for (const [runId, value, allowed] of [
    ['1', 'draft', false],
    ['2', 'new', false],
    ['1', 'new', true],
  ] as const) {
    const screen = { ...initial, runId, elements: [{ ...field, value }] };
    const f = fixture({ operations, initial: screen });
    f.read.mockResolvedValue(screen);
    await f.review.commitCandidate!({ ...edit, value: 'different' }, { operationId: 'b' });
    expect(f.dispatch).toHaveBeenCalledTimes(allowed ? 1 : 0);
    await f.review.close();
  }
});

it.each(['reserve', 'validation', 'dispatch', 'verification'])('fails closed at the %s fence', async (stage) => {
  const reserveRead = vi
    .fn()
    .mockReturnValueOnce(stage !== 'validation')
    .mockReturnValue(false);
  const f = fixture({ reserveRead });
  const result = await f.review.commitCandidate!(edit, {
    reserve: () => stage !== 'reserve',
    dispatch: () => stage !== 'dispatch',
  });
  expect(f.read).toHaveBeenCalledTimes(['reserve', 'validation'].includes(stage) ? 0 : 1);
  expect(f.dispatch).toHaveBeenCalledTimes(stage === 'verification' ? 1 : 0);
  expect(result.disposition).toBe(stage === 'verification' ? 'unknown' : 'changed');
  await f.review.close();
});
