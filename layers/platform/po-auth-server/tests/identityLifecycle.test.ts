import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { Effect, Exit, Latch, Scope } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

import { createIdentityHome } from '../src/services/identityHome';
import { acquireIdentityHome, identityCallbacks, recoveryScheduler } from '../src/services/identityLifecycle';

const config = {
  issuer: 'https://po.example.test',
  jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789',
  filename: ':memory:',
};
const email = { async send() {} };
const scopes: Scope.Closeable[] = [];
function lifetime() {
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  return scope;
}
afterEach(async () => {
  vi.useRealTimers();
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
});

it('preserves standalone startup error identity and closes partially initialized storage exactly once', async () => {
  const failure = new Error('alarm failed', { cause: new Error('storage') });
  const db = await openNodeSqliteDatabase(':memory:');
  const close = vi.spyOn(db, 'close');
  await expect(
    createIdentityHome(config, {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1, open: async () => db },
      email,
      scheduleRecovery: async () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
  expect(close).toHaveBeenCalledTimes(1);
  await expect(
    createIdentityHome(config, {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: {
        abiVersion: 1,
        open: async () => {
          throw failure;
        },
      },
      email,
    }),
  ).rejects.toBe(failure);
});

it('settles an admitted write and audit before Node scope disposal, even after request cancellation', async () => {
  const scope = lifetime();
  const db = await openNodeSqliteDatabase(':memory:');
  const close = vi.spyOn(db, 'close');
  const log: string[] = [];
  const { invoke } = await Effect.runPromise(
    Effect.gen(function* () {
      yield* acquireIdentityHome(config, {
        crypto: NodeWebSecurityCryptoLive,
        sqlite: { abiVersion: 1, open: async () => db },
        email,
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          log.push('detach');
        }),
      );
      const callbacks = yield* identityCallbacks({ runExit: Effect.runPromiseExit });
      yield* Effect.addFinalizer(callbacks.drain);
      return callbacks;
    }).pipe(Scope.provide(scope)),
  );
  const controller = new AbortController();
  const request = new Request(config.issuer, { method: 'POST', signal: controller.signal });
  const started = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  const result = invoke(async () => {
    started.openUnsafe();
    await Effect.runPromise(release.await);
    await db.run('INSERT INTO identity_enrolled (subject) VALUES (?)', 'owner');
    log.push('audit');
    return new Response();
  }, request);
  await Effect.runPromise(started.await);
  controller.abort(new Error('retired'));
  const closing = Effect.runPromise(Scope.close(scope, Exit.void));
  expect(close).not.toHaveBeenCalled();
  release.openUnsafe();
  expect((await result)?.status).toBe(200);
  await closing;
  expect(log).toEqual(['audit', 'detach']);
  expect(close).toHaveBeenCalledTimes(1);
  const late = vi.fn(async () => new Response());
  await expect(invoke(late, request)).rejects.toBe(controller.signal.reason);
  expect(await invoke(late)).toBeUndefined();
  expect(late).not.toHaveBeenCalled();
});

it('reschedules Node alarms, retries on the minute and joins pending recovery before shutdown', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const scope = lifetime();
  const scheduler = await Effect.runPromise(recoveryScheduler);
  const release = Latch.makeUnsafe();
  const notice = vi.fn();
  const recover = vi
    .fn(async () => {})
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('storage'))
    .mockImplementationOnce(() => Effect.runPromise(release.await));
  await Effect.runPromise(scheduler.start(recover, notice, recover).pipe(Scope.provide(scope)));
  await vi.advanceTimersByTimeAsync(0);
  expect(recover).toHaveBeenCalledTimes(1);
  await scheduler.scheduleRecovery(Date.now() + 100);
  await vi.advanceTimersByTimeAsync(50);
  await scheduler.scheduleRecovery(undefined);
  await vi.advanceTimersByTimeAsync(100);
  expect(recover).toHaveBeenCalledTimes(1);
  await scheduler.scheduleRecovery(Date.now() + 100);
  await vi.advanceTimersByTimeAsync(150);
  expect(notice).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recover).toHaveBeenCalledTimes(3);
  let closed = false;
  const closing = Effect.runPromise(Scope.close(scope, Exit.void)).then(() => {
    closed = true;
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(closed).toBe(false);
  release.openUnsafe();
  await closing;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(recover).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('expires barriers before readiness but joins slow outbox delivery only at shutdown', async () => {
  const scope = lifetime();
  const scheduler = await Effect.runPromise(recoveryScheduler);
  const db = await openNodeSqliteDatabase(':memory:');
  const stages: string[] = [];
  const started = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  const purge = vi.fn(async () => {
    started.openUnsafe();
    await Effect.runPromise(release.await);
    return { status: 'complete' as const, receipt: 'test' };
  });
  const home = await Effect.runPromise(
    acquireIdentityHome(config, {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1, open: async () => db },
      email,
      startupStage: (stage) => stages.push(stage),
      scheduleRecovery: scheduler.scheduleRecovery,
      purgePersonalOrg: purge,
    }).pipe(Scope.provide(scope)),
  );
  expect(stages).toEqual(['auth-schema', 'registry-migrations', 'issuer-keys', 'recovery-alarm']);
  await db.run("INSERT INTO revocation_barriers VALUES (1,'draining',0)");
  await db.run("INSERT INTO identity_outbox (id,kind,payload) VALUES ('job','purge','test')");
  try {
    await home.prepareRecovery();
    expect(await db.get('SELECT state FROM revocation_barriers WHERE id=1')).toEqual({ state: 'effective' });
    expect(purge).not.toHaveBeenCalled();
    await Effect.runPromise(scheduler.start(home.runDueRecovery, vi.fn(), home.drainOutbox).pipe(Scope.provide(scope)));
    await Effect.runPromise(started.await);
    await home.drainOutbox();
    expect(purge).toHaveBeenCalledTimes(1);
    const close = vi.spyOn(db, 'close');
    const closing = Effect.runPromise(Scope.close(scope, Exit.void));
    expect(close).not.toHaveBeenCalled();
    release.openUnsafe();
    await closing;
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    release.openUnsafe();
  }
});
