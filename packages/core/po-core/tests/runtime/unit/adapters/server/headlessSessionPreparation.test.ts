import { describe, expect, it, vi } from 'vitest';

import { createSessionPreparation } from '../../../../../src/systems/main/adapters/headlessSessionPreparation';
import type { HeadlessSessionState } from '../../../../../src/systems/main/adapters/headlessSessionState';

function fixture() {
  const startup = new AbortController();
  const settings = { profile: 1 };
  const shared = {
    options: { startupSignal: startup.signal },
    headlessHost: { status: { ready: true }, promptCompositionRevision: 1 },
    runtime: { storageQuarantined: false, settingsSwitch: { revisions: () => settings } },
    surfaceRevision: 1,
    currentModel: { provider: 'local', id: 'one' },
  };
  return { startup, settings, shared, gate: createSessionPreparation(shared as unknown as HeadlessSessionState) };
}

describe('session activation', () => {
  it('cancels only one waiter and does not let a later caller disconnect close a published generation', async () => {
    const { gate, startup } = fixture();
    const caller = new AbortController();
    const first = gate.awaitContextReady(caller.signal);
    const render = vi.fn();
    const second = gate.awaitContextReady().then(render);
    caller.abort(new Error('cancelled'));
    await expect(first).rejects.toThrow('cancelled');
    expect(render).not.toHaveBeenCalled();
    gate.publish();
    await second;
    startup.abort();
    expect(render).toHaveBeenCalledOnce();
    gate.assertCurrent();
    gate.dispose();
    expect(() => gate.assertCurrent()).toThrow();
  });

  it.each(['failed', 'superseded', 'disposed'])('never revives a %s host', async (reason) => {
    const { gate, startup } = fixture();
    const pending = gate.awaitContextReady();
    if (reason === 'superseded') startup.abort();
    else if (reason === 'failed') gate.fail(new Error('activation failed'));
    else gate.dispose();
    expect(gate.phase).toBe(reason);
    expect(() => gate.publish()).toThrow();
    await expect(pending).rejects.toThrow();
    await expect(gate.awaitContextReady()).rejects.toThrow();
    const replacement = fixture().gate;
    replacement.publish();
    replacement.assertCurrent();
    expect(() => gate.assertCurrent()).toThrow();
  });

  it('rejects context from another generation, stale settings, tools, model and quarantine', () => {
    const { gate, settings, shared } = fixture();
    gate.publish();
    const other = fixture().gate;
    other.publish();
    let before = gate.rendered();
    expect(Object.isFrozen(before)).toBe(true);
    expect(() => other.assertCurrent(before)).toThrow();
    for (const change of [
      () => settings.profile++,
      () => shared.surfaceRevision++,
      () => shared.headlessHost.promptCompositionRevision++,
      () => {
        shared.currentModel.id = 'two';
      },
      () => gate.rendered(),
      () => {
        shared.runtime.storageQuarantined = true;
      },
    ]) {
      before = gate.capture();
      gate.assertCurrent(before);
      change();
      expect(() => gate.assertCurrent(before)).toThrow();
    }
  });
});
