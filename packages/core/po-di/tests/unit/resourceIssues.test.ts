import { Deferred, Effect, Exit, Scope } from 'effect';
import { expect, it } from 'vitest';

import { makeDiResourceIssues, type DiResourceIssue } from '../../src/exports/readiness';

const key = { boundary: 'workspace', provider: 'profiles', resource: 'persona', operation: 'load' };

it('escalates one incident for 100 agents, retains failures and opens a fresh incident after recovery', async () => {
  const events: DiResourceIssue[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const issues = yield* makeDiResourceIssues(
          (issue) =>
            Effect.gen(function* () {
              events.push(issue);
              yield* Deferred.succeed(events.length === 1 ? first : second, undefined);
            }),
          0,
        );
        const agents = Array.from({ length: 100 }, () => Symbol());
        const failure = (agent: symbol) => Effect.flip(issues.track(agent, key, Effect.fail('sensitive failure')));
        const failures = yield* Effect.forEach(agents, failure, { concurrency: 'unbounded' });
        expect(failures).toEqual(agents.map(() => 'sensitive failure'));
        yield* Deferred.await(first);
        expect(events).toEqual([{ ...key, affected: 100, failures: 100 }]);
        yield* failure(agents[0]);
        expect(yield* issues.snapshot).toEqual([{ ...key, affected: 100, failures: 101 }]);
        yield* issues.track(agents[0], key, Effect.void);
        yield* Effect.forEach(agents.slice(1), issues.retire);
        expect(yield* issues.snapshot).toEqual([]);
        yield* failure(agents[0]);
        yield* Deferred.await(second);
        expect(events).toEqual([
          { ...key, affected: 100, failures: 100 },
          { ...key, affected: 1, failures: 1 },
        ]);
      }),
    ),
  );
});

it('keeps distinct owners separate, catches defects, ignores cancellation and stops delivery on shutdown', async () => {
  const events: DiResourceIssue[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const issues = yield* Scope.provide(scope)(
        makeDiResourceIssues(
          (issue) =>
            Effect.sync(() => {
              events.push(issue);
            }),
          '1 hour',
        ),
      );
      const member = Symbol();
      yield* Effect.exit(issues.track(member, key, Effect.interrupt));
      expect(yield* issues.snapshot).toEqual([]);
      yield* Effect.exit(issues.track(member, key, Effect.die('defect')));
      yield* Effect.exit(issues.track(member, { ...key, boundary: 'elsewhere' }, Effect.fail('remote failure')));
      expect(yield* issues.snapshot).toHaveLength(2);
      yield* Scope.close(scope, Exit.void);
      expect(yield* issues.snapshot).toEqual([]);
      expect(events).toEqual([]);
    }),
  );
});
