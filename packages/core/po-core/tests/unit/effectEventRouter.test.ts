import { Effect, Exit, Option, Scope } from 'effect';
import { describe, expect, it } from 'vitest';

import { makeEventRouter } from '../../src/server/effectEventRouter';
import { makeScopeRuntime } from '../../src/server/effectScopeRuntime';

function tree() {
  const scopes = makeScopeRuntime();
  scopes.openWorkspace('w1');
  scopes.openWorkspace('w2');
  scopes.openSession('s1', 'w1');
  scopes.openSession('s2', 'w2');
  return { scopes, router: makeEventRouter(scopes) };
}

describe('effectEventRouter', () => {
  it('emits upward from the emitting scope to the host, nearest first', async () => {
    const { router } = tree();
    const heard: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* router.on('host', 'changed', (value: string) => heard.push(`host:${value}`));
          yield* router.on('workspace:w1', 'changed', (value: string) => heard.push(`w1:${value}`));
          yield* router.on('workspace:w2', 'changed', (value: string) => heard.push(`w2:${value}`));
          yield* router.on('session:s1', 'changed', (value: string) => heard.push(`s1:${value}`));
          yield* router.on('session:s2', 'changed', (value: string) => heard.push(`s2:${value}`));
          yield* router.emit('session:s1', 'changed', 'a');
        }),
      ),
    );
    expect(heard).toEqual(['s1:a', 'w1:a', 'host:a']);
  });

  it('broadcasts downward to the scope and every scope beneath it', async () => {
    const { router } = tree();
    const heard: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* router.on('host', 'reload', () => heard.push('host'));
          yield* router.on('workspace:w1', 'reload', () => heard.push('w1'));
          yield* router.on('session:s1', 'reload', () => heard.push('s1'));
          yield* router.on('session:s2', 'reload', () => heard.push('s2'));
          yield* router.broadcast('workspace:w1', 'reload', undefined);
          expect(heard.sort()).toEqual(['s1', 'w1']);
          heard.length = 0;
          yield* router.broadcast('host', 'reload', undefined);
        }),
      ),
    );
    expect(heard.sort()).toEqual(['host', 's1', 's2', 'w1']);
  });

  it('answers synchronous queries with the first Option.some, like Effect bail', async () => {
    const { router } = tree();
    const asked: string[] = [];
    const scope = Effect.runSync(Scope.make());
    Effect.runSync(
      Scope.provide(scope)(
        Effect.gen(function* () {
          yield* router.onQuery('session:s1', 'po/team/inline-resume', (sessionId: string) => {
            asked.push('none');
            return sessionId === 's1' ? Option.none() : Option.some('never');
          });
          yield* router.onQuery('host', 'po/team/inline-resume', (sessionId: string, hash: string) => {
            asked.push('host');
            return Option.some(`${sessionId}:${hash}`);
          });
          yield* router.onQuery('workspace:w1', 'po/team/inline-resume', () => {
            asked.push('w1');
            return Option.some('run-1');
          });
        }),
      ),
    );
    expect(router.query('session:s1', 'po/team/inline-resume', 's1', 'hash')).toEqual(Option.some('run-1'));
    expect(asked).toEqual(['none', 'w1']);
    expect(router.query('session:s2', 'po/team/inline-resume', 's2', 'hash')).toEqual(Option.some('s2:hash'));
    expect(router.query('session:s1', 'missing')).toEqual(Option.none());
    Effect.runSync(Scope.close(scope, Exit.void));
    expect(router.query('session:s1', 'po/team/inline-resume', 's1', 'hash')).toEqual(Option.none());
  });

  it('ends subscriptions with their scope and isolates a failing listener', async () => {
    const { router } = tree();
    const heard: string[] = [];
    const generation = Effect.runSync(Scope.make());
    Effect.runSync(
      Scope.provide(generation)(
        Effect.gen(function* () {
          yield* router.on('session:s1', 'tick', () => {
            throw new Error('broken listener');
          });
          yield* router.on('session:s1', 'tick', () => heard.push('old'));
        }),
      ),
    );
    await Effect.runPromise(router.emit('session:s1', 'tick', undefined));
    expect(heard).toEqual(['old']);
    Effect.runSync(Scope.close(generation, Exit.void));
    await Effect.runPromise(router.emit('session:s1', 'tick', undefined));
    expect(heard).toEqual(['old']);
  });

  it('releases each registration of the same listener and hook on its own', async () => {
    const { router } = tree();
    const heard: string[] = [];
    const listener = () => void heard.push('tick');
    const hook = () => Option.some('answer');
    const one = Effect.runSync(Scope.make());
    const two = Effect.runSync(Scope.make());
    for (const scope of [one, two])
      Effect.runSync(
        Scope.provide(scope)(
          Effect.gen(function* () {
            yield* router.on('session:s1', 'tick', listener);
            yield* router.onQuery('session:s1', 'ask', hook);
          }),
        ),
      );
    Effect.runSync(Scope.close(one, Exit.void));
    await Effect.runPromise(router.emit('session:s1', 'tick', undefined));
    expect(heard).toEqual(['tick']);
    expect(router.query('session:s1', 'ask')).toEqual(Option.some('answer'));
    Effect.runSync(Scope.close(two, Exit.void));
    await Effect.runPromise(router.emit('session:s1', 'tick', undefined));
    expect(heard).toEqual(['tick']);
    expect(router.query('session:s1', 'ask')).toEqual(Option.none());
  });
});
