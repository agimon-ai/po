import type { SessionRef, SessionSwitchRef } from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { selectEffectiveSettings } from '../../src/web/lib/sessionLifecycleSelectors';
import { bindSessionProtocol } from '../../src/web/lib/sessionProtocolCommands';
import {
  applySettingsSwitch,
  bindSettingClient,
  confirmSettingsSend,
  loadSettingOptions,
  pickMode,
  pickSetting,
  queueFollowUpWithAck,
  resetSessionStores,
  retrySettingsSwitch,
  selectFastMode,
  selectModel,
  selectThinkingLevel,
  sessionStoreFor,
  submitMessageWithAck,
} from '../../src/web/stores/sessionStore';

const id = 's1';
const state = () => sessionStoreFor(id).state;
const client = () => state().settingClient!;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function accepted(requestId: string, key: string, revision: number) {
  return { status: 'accepted', id: 'switch', winners: { [key]: { requestId, revision } } };
}
const change = { id: 'switch', phase: 'waiting', to: {}, from: {}, retryable: false };
const releases: Array<() => void> = [];
async function setup(overrides: Record<string, unknown> = {}) {
  const ref = {
    release: vi.fn(),
    modelCapabilities: vi.fn(async () => ({ thinkingLevels: ['low', 'high'], fast: true })),
    prompt: vi.fn(),
    enqueueAutomatic: vi.fn(),
    confirmQueued: vi.fn(),
    ...overrides,
  };
  const release = bindSettingClient(id, async () => ref as unknown as SessionSwitchRef);
  releases.push(bindSessionProtocol(id, {} as SessionRef, () => {}));
  await Promise.resolve();
  return { ref, release };
}
afterEach(() => {
  for (const release of releases.splice(0)) release();
  resetSessionStores();
});
describe('negotiated session settings', () => {
  it('skips compaction only on explicit retry of an eligible failure', async () => {
    const retry = vi.fn();
    await setup({ retry });
    const failed = { ...change, phase: 'failed', retryable: true, compactionFailed: true };
    applySettingsSwitch(id, failed);
    applySettingsSwitch(id, { ...failed, canSkipCompaction: 'true' });
    expect(state().settingsSwitch).toEqual(failed);
    retrySettingsSwitch(id, change.id, true);
    expect(retry).not.toHaveBeenCalled();
    applySettingsSwitch(id, { ...failed, canSkipCompaction: true });
    retrySettingsSwitch(id, change.id);
    expect(retry).toHaveBeenCalledExactlyOnceWith({ id: change.id, requestId: expect.any(String) });
    await Promise.resolve();
    retrySettingsSwitch(id, change.id, true);
    expect(retry).toHaveBeenLastCalledWith({ id: change.id, requestId: expect.any(String), withoutCompaction: true });
  });
  it('shows the latest domain set synchronously and holds the prompt until the coalesced admission', async () => {
    const { ref } = await setup();
    const responses = [deferred<Response>(), deferred<Response>()];
    let n = 0;
    const request = vi.fn(() => responses[n++].promise);
    pickSetting(id, 'domains', ['a'], request);
    const first = client().intents.domains.requestId;
    pickSetting(id, 'domains', ['a', 'b'], request);
    pickSetting(id, 'domains', [], request);
    const last = client().intents.domains.requestId;
    expect(selectEffectiveSettings(state()).values.domains).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    const sending = submitMessageWithAck('hello', [], id);
    responses[0].resolve(Response.json(accepted(first, 'domains', 1)));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(client().intents.domains.requestId).toBe(last);
    expect(ref.prompt).not.toHaveBeenCalled();
    responses[1].resolve(Response.json(accepted(last, 'domains', 2)));
    expect(await sending).toBe(true);
    expect(ref.prompt).toHaveBeenCalledWith(expect.objectContaining({ displayedRevisions: { domains: 2 } }));
    applySettingsSwitch(id, { ...change, phase: 'complete', winners: accepted(last, 'domains', 2).winners });
    expect(client().intents.domains).toBeUndefined();
  });
  it('keeps a Live call shown as on while another mode is switched on or off', async () => {
    await setup();
    const on = { ...change, from: { mode: [] }, to: { mode: ['computer-use'] } };
    const off = { ...change, from: { mode: ['computer-use'] }, to: { mode: [] } };
    const shown = (committed: string[]) =>
      selectEffectiveSettings(state(), {}, { mode: committed }).values.mode?.toSorted();
    for (const phase of ['waiting', 'applying', 'complete'] as const) {
      applySettingsSwitch(id, { ...on, id: 'on-' + phase, phase });
      expect(shown(['voice-auto'])).toEqual(['computer-use', 'voice-auto']);
      expect(shown([])).toEqual(['computer-use']);
      applySettingsSwitch(id, { ...off, id: 'off-' + phase, phase });
      expect(shown(['computer-use', 'voice-auto'])).toEqual(['voice-auto']);
      expect(shown(['computer-use'])).toEqual([]);
    }
  });
  it('overlays queued values and edits each mode independently, then follows another winner', async () => {
    await setup();
    applySettingsSwitch(id, { ...change, to: { mode: ['a'] }, queued: { id: 'next', to: { mode: ['b'] } } });
    const request = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { requestId, mode } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      return Response.json(accepted(requestId, 'mode:' + mode, 1));
    });
    pickMode(id, 'a', true, false, request);
    pickMode(id, 'a', false, false, request);
    pickMode(id, 'a', true, false, request);
    pickMode(id, 'b', false, false, request);
    expect(selectEffectiveSettings(state()).values.mode).toEqual(['a']);
    await vi.waitFor(() => expect(client().intents['mode:a'].state).toBe('admitted'));
    expect(request).toHaveBeenCalledTimes(3);
    applySettingsSwitch(id, { ...change, to: { mode: [] }, winners: accepted('other', 'mode:a', 2).winners });
    expect(client().errors['mode:a']).toBe('Changed on another device');
    expect(selectEffectiveSettings(state()).values.mode).toEqual([]);
  });
  it('does not submit a queued message or prompt after refusal, even without an open picker', async () => {
    const { ref } = await setup();
    pickSetting(id, 'profile', ['removed'], async () => Response.json({ error: 'Unknown profile' }, { status: 404 }));
    expect(await queueFollowUpWithAck('draft', [], id)).toBe(false);
    expect(await submitMessageWithAck('draft', [], id)).toBe(false);
    expect(ref.enqueueAutomatic).not.toHaveBeenCalled();
    expect(ref.prompt).not.toHaveBeenCalled();
    expect(client().errors.profile).toBe('Unknown profile');
  });
  it('fails the overlapping send but releases subsequent sends after a rejected pick', async () => {
    await setup();
    const response = deferred<Response>();
    pickMode(id, 'custom', false, false, () => response.promise);
    const waiting = submitMessageWithAck('first', [], id);
    response.resolve(Response.json({ error: 'Unavailable' }, { status: 409 }));
    expect(await waiting).toBe(false);
    expect(client().errors['mode:custom']).toBeTruthy();
    expect(await submitMessageWithAck('later', [], id)).toBe(true);
  });
  it.each(['superseded', 'accepted', 'joined', 'queued', 'unchanged', 'rejected', null])(
    'looks up uncertain picks without replay: %s',
    async (status) => {
      const { release } = await setup();
      const request = vi.fn(async () => {
        throw new Error('lost');
      });
      pickSetting(id, 'preset', ['p'], request);
      const requestId = client().intents.preset.requestId;
      expect(await submitMessageWithAck('draft', [], id)).toBe(false);
      release();
      expect(client().pending.preset).toBe('Confirming…');
      const outcome = vi.fn(async () => (status ? { ...accepted(requestId, 'preset', 1), status } : null));
      await setup({ outcome });
      await Promise.resolve();
      expect(outcome).toHaveBeenCalledWith({ requestId });
      expect(request).toHaveBeenCalledTimes(1);
      if (status === 'accepted' || status === 'joined' || status === 'queued')
        expect(client().intents.preset.state).toBe('admitted');
      else expect(client().intents.preset).toBeUndefined();
      if (!status) expect(client().errors.preset).toBe('Not applied. Pick again.');
    },
  );
  it('combines dependent picks with the target model and refreshes remote capabilities', async () => {
    const first = deferred<unknown>();
    const setModelSettings = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ status: 'unchanged', id: '' });
    const { ref } = await setup({ setModelSettings });
    selectModel('codex', 'b', id);
    selectThinkingLevel('max', id);
    selectFastMode(true, id);
    const send = queueFollowUpWithAck('hi', [], id);
    await vi.waitFor(() => expect(setModelSettings).toHaveBeenCalledTimes(1));
    expect(selectEffectiveSettings(state()).values.thinking).toEqual(['high']);
    first.resolve({ status: 'accepted', id: 'one' });
    expect(await send).toBe(true);
    expect(setModelSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: { provider: 'codex', id: 'b' }, fast: true, thinkingLevel: 'high' }),
    );
    applySettingsSwitch(id, { ...change, to: { model: ['other/c'] } });
    expect(ref.modelCapabilities).toHaveBeenLastCalledWith({ provider: 'other', id: 'c' });
  });
  it('retains the last list, flags removed choices and ignores stale refreshes', async () => {
    await setup();
    const late = deferred<Response>();
    const options = (id: string) => Response.json({ options: [{ id, label: id }] });
    const old = loadSettingOptions(id, 'domains', () => late.promise);
    await loadSettingOptions(id, 'domains', async () => options('A'));
    late.resolve(options('B'));
    await old;
    await loadSettingOptions(id, 'domains', async () => {
      throw new Error();
    });
    expect(client().options.domains).toMatchObject({ error: "Couldn't refresh", items: [{ id: 'A' }] });
    await loadSettingOptions(id, 'domains', async () => options('C'));
    expect(client().options.domains?.items).toMatchObject([{ id: 'C' }, { id: 'A', removed: true }]);
  });
  it('confirms using the revisions displayed before a newer projection arrived', async () => {
    const { ref } = await setup();
    applySettingsSwitch(id, { ...change, winners: accepted('other', 'fast', 2).winners });
    const confirmation = confirmSettingsSend(id, 'q');
    applySettingsSwitch(id, { ...change, winners: accepted('other', 'fast', 3).winners });
    expect(await confirmation).toBe(true);
    expect(ref.confirmQueued).toHaveBeenCalledWith({ id: 'q', displayedRevisions: { fast: 2 } });
  });

  it('retains a dialog wait without enabling a mode until an answer closes it', async () => {
    await setup();
    pickMode(id, 'plan', true, true);
    expect(client().pending['mode:plan']).toBe('Waiting for your answer');
    const store = sessionStoreFor(id);
    store.setState((s) => ({
      ...s,
      dialog: { id: 'question', method: 'confirm', title: 'Plan?' } as NonNullable<typeof s.dialog>,
    }));
    expect(selectEffectiveSettings(state()).values.mode).toBeUndefined();
    store.setState((s) => ({ ...s, dialog: null }));
    expect(client().pending['mode:plan']).toBeUndefined();
  });
  it('never writes a waiting replacement after disconnection or reconnection', async () => {
    const { release } = await setup();
    const slow = deferred<Response>();
    const request = vi.fn(() => slow.promise);
    pickSetting(id, 'preset', ['a'], request);
    pickSetting(id, 'preset', ['b'], request);
    const send = submitMessageWithAck('draft', [], id);
    release();
    expect(await send).toBe(false);
    expect(client().connected).toBe(false);
    pickSetting(id, 'preset', ['c'], request);
    await setup();
    slow.resolve(Response.json({ status: 'unchanged', id: 'first' }));
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('reports failure readback and clears successful successor intents despite unrelated failed axes', async () => {
    await setup();
    const request = async () => Response.json(accepted(client().intents.profile.requestId, 'profile', 1));
    pickSetting(id, 'profile', ['new'], request);
    await vi.waitFor(() => expect(client().intents.profile.state).toBe('admitted'));
    const own = client().intents.profile.requestId;
    applySettingsSwitch(id, {
      ...change,
      phase: 'failed',
      failedAxes: ['preset'],
      actual: { profile: ['new'], preset: ['old'] },
      winners: accepted(own, 'profile', 1).winners,
    });
    expect(client().intents.profile).toBeUndefined();
    expect(client().errors.profile).toBeUndefined();
    expect(selectEffectiveSettings(state()).values.preset).toEqual(['old']);
  });
  it('rejects stale projections without advancing the send stamp to a value never displayed', async () => {
    const { ref } = await setup();
    applySettingsSwitch(id, { ...change, to: { preset: ['b'] }, winners: accepted('second', 'preset', 2).winners });
    applySettingsSwitch(id, { ...change, to: { preset: ['a'] }, winners: accepted('first', 'preset', 1).winners });
    applySettingsSwitch(id, { ...change, to: { preset: ['a'] }, winners: {} });
    expect(selectEffectiveSettings(state()).values.preset).toEqual(['b']);
    expect(await submitMessageWithAck('ok', [], id)).toBe(true);
    expect(ref.prompt).toHaveBeenCalledWith(expect.objectContaining({ displayedRevisions: { preset: 2 } }));
  });
  it('does not downgrade an unconfirmed write to an unstamped legacy prompt', async () => {
    const { release } = await setup();
    pickSetting(id, 'preset', ['new'], () => deferred<Response>().promise);
    release();
    const prompt = vi.fn();
    releases.push(bindSessionProtocol(id, { prompt } as unknown as SessionRef, () => {}));
    bindSettingClient(id, async () => {
      throw Object.assign(new Error('missing'), { code: 'not_found' });
    });
    await vi.waitFor(() => expect(client().errors.recovery).toBeDefined());
    expect(await submitMessageWithAck('draft', [], id)).toBe(false);
    expect(prompt).not.toHaveBeenCalled();
  });
  it('falls back only when the old host explicitly lacks the sidecar', async () => {
    const prompt = vi.fn();
    releases.push(bindSessionProtocol(id, { prompt } as unknown as SessionRef, () => {}));
    bindSettingClient(id, async () => {
      throw Object.assign(new Error('unavailable'), { code: 'forbidden' });
    });
    await vi.waitFor(() => expect(client().errors.recovery).toBeDefined());
    expect(await submitMessageWithAck('draft', [], id)).toBe(false);
    bindSettingClient(id, async () => {
      throw Object.assign(new Error('missing'), { code: 'not_found' });
    });
    await vi.waitFor(() => expect(client().enabled).toBe(false));
    expect(await submitMessageWithAck('ok', [], id)).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0][0]).not.toHaveProperty('displayedRevisions');
  });
});
