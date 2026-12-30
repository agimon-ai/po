import { createPoSessionLifecycle } from '../../../../src/services/sessionLifecycle';

const session = 'session';

describe('session lifecycle', () => {
  it('retries workspace admission without adding a public failure reason', () => {
    const authority = createPoSessionLifecycle();
    expect(authority.classify(Object.assign(new Error(), { lifecycleReason: 'workspace_not_ready' }))).toEqual({
      reason: 'open_failed',
      retryable: true,
    });
    for (const lifecycleReason of ['profile_timeout', 'recovery_timeout']) {
      expect(authority.classify(Object.assign(new Error(), { lifecycleReason }))).toEqual({
        reason: lifecycleReason,
        retryable: true,
      });
    }
    expect(authority.classify(new Error())).toEqual({ reason: 'open_failed', retryable: false });
  });
  it('reserves before notifying, joins only the same attempt, and orders nested notifications', async () => {
    const authority = createPoSessionLifecycle();
    const observed: string[] = [];
    authority.subscribe(({ state, attemptId }) => {
      if (state === 'opening') authority.transition(session, attemptId, 'waiting_profile');
    });
    authority.subscribe(({ state }) => observed.push(state));
    const attempt = authority.begin(session, 'wake');
    expect(authority.opening(session)).toBe(attempt);
    expect(authority.begin(session, 'wake', attempt)).toBe(attempt);
    expect(() => authority.begin(session, 'create')).toThrow();
    expect(() => authority.transition(session, attempt.id, 'removed')).toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(observed).toEqual(['opening', 'waiting_profile']);
  });

  it('cannot resurrect or change a reused session from the old attempt', () => {
    const authority = createPoSessionLifecycle();
    expect(authority.snapshot(session)).toBeUndefined();
    authority.rememberDormant(session);
    expect(authority.snapshot(session)?.state).toBe('dormant');
    const first = authority.begin(session, 'wake');
    authority.transition(session, first.id, 'stopping');
    authority.transition(session, first.id, 'removed');
    expect(first.signal.aborted).toBe(true);
    expect(authority.snapshot(session)).toBeUndefined();
    const second = authority.begin(session, 'create');
    expect(authority.transition(session, first.id, 'ready')).toBe(false);
    authority.fail(session, first.id, new Error(), { cancelled: false, recorded: false });
    expect(authority.snapshot(session)).toMatchObject({ attemptId: second.id, state: 'opening' });
  });

  it('reports a fixed failure and aborts sibling gates', async () => {
    const authority = createPoSessionLifecycle();
    const attempt = authority.begin(session, 'boot');
    const view = authority.sessionView(attempt);
    let gateSignal: AbortSignal | undefined;
    view.registerGate('pending', (signal) => {
      gateSignal = signal;
      return new Promise<void>(() => {});
    });
    view.registerGate('broken', () => {
      throw new Error('private provider details');
    });
    const error = await authority.runGates(attempt).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ lifecycleReason: 'plugin_not_ready', retryable: true });
    expect(gateSignal?.aborted).toBe(true);
    authority.fail(session, attempt.id, error, { cancelled: false, recorded: true });
    expect(view.snapshot()).toMatchObject({ state: 'failed', reason: 'plugin_not_ready' });
  });

  it.each([
    ['provider_not_ready', true],
    ['profile_not_applied', false],
  ] as const)(
    'preserves the safe classification of required readiness failures (%s)',
    async (lifecycleReason, retryable) => {
      const authority = createPoSessionLifecycle();
      const attempt = authority.begin(session, 'boot');
      authority.sessionView(attempt).registerGate('profile', () => {
        throw Object.assign(new Error('private detail'), { lifecycleReason });
      });
      const failure = authority.runGates(attempt);
      await expect(failure).rejects.toMatchObject({ lifecycleReason, retryable });
      await expect(failure).rejects.not.toThrow('private detail');
    },
  );
  it('bounds a hanging gate and lets stop interrupt another gate without its cooperation', async () => {
    const authority = createPoSessionLifecycle({ gateTimeoutMs: 1 });
    const attempt = authority.begin(session, 'wake');
    authority.sessionView(attempt).registerGate('slow', () => new Promise<void>(() => {}));
    await expect(authority.runGates(attempt)).rejects.toMatchObject({ lifecycleReason: 'plugin_not_ready' });
    authority.fail(session, attempt.id, new Error(), { cancelled: false, recorded: true });

    const next = authority.begin(session, 'wake');
    authority.sessionView(next).registerGate('slow', () => new Promise<void>(() => {}));
    const pending = authority.runGates(next);
    expect(authority.snapshot(session)?.state).toBe('waiting_plugin');
    authority.transition(session, next.id, 'stopping');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    authority.transition(session, next.id, 'dormant');
    expect(authority.snapshot(session)?.state).toBe('dormant');
  });

  it('rejects duplicate gate ids from independent owners and allows re-registration after disposal or retry', () => {
    const authority = createPoSessionLifecycle();
    const attempt = authority.begin(session, 'boot');
    const firstView = authority.sessionView(attempt);
    const secondView = authority.sessionView(attempt);
    const disposeFirst = firstView.registerGate('po/profile-readiness', () => undefined);

    expect(() => secondView.registerGate('po/profile-readiness', () => undefined)).toThrow(
      "Session startup gate 'po/profile-readiness' is already registered.",
    );

    disposeFirst();
    const disposeSecond = secondView.registerGate('po/profile-readiness', () => undefined);
    disposeSecond();

    authority.fail(session, attempt.id, new Error(), { cancelled: false, recorded: true });
    const retry = authority.begin(session, 'retry');
    const retryView = authority.sessionView(retry);
    expect(() => retryView.registerGate('po/profile-readiness', () => undefined)).not.toThrow();
  });

  it('isolates hub instances, session-bound views, and observer failures', async () => {
    const brokenReporter = () => {
      throw new Error('reporter');
    };
    const authority = createPoSessionLifecycle({ onError: brokenReporter });
    const another = createPoSessionLifecycle();
    const a = authority.begin(session, 'create');
    const b = another.begin(session, 'create');
    expect(a.id).toBe(b.id);
    expect(() => authority.begin(session, 'create', b)).toThrow();
    authority.subscribe(() => {
      throw new Error('observer');
    });
    const observed: string[] = [];
    authority.sessionView(a).subscribe((snapshot) => observed.push(snapshot.sessionId));
    authority.begin('other', 'create');
    authority.transition(session, a.id, 'ready');
    await Promise.resolve();
    expect(observed).toEqual([session]);
    expect(another.snapshot(session)?.state).toBe('opening');
  });
});
