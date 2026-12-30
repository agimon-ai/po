import { Cause, Effect, Exit, Scope, type Duration } from 'effect';

/** Use stable identifiers only. Do not include prompts, remote error bodies or credentials. */
export interface DiResourceIssueKey {
  readonly boundary: string;
  readonly provider: string;
  readonly resource: string;
  readonly operation: string;
}

export interface DiResourceIssue extends DiResourceIssueKey {
  readonly affected: number;
  readonly failures: number;
}

interface Incident {
  readonly key: DiResourceIssueKey;
  readonly members: Set<symbol>;
  failures: number;
}

function snapshot({ key, members, failures }: Incident): DiResourceIssue {
  return Object.freeze({ ...key, affected: members.size, failures });
}

/** One incident per dependency until every affected owner recovers or retires. */
export function makeDiResourceIssues(
  subscriber: (issue: DiResourceIssue) => Effect.Effect<void>,
  collectFor: Duration.Input = '250 millis',
) {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const active = new Map<string, Incident>();
    let closed = false;
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        closed = true;
        active.clear();
      }),
    );

    const clear = (id: string, member: symbol) => {
      const issue = active.get(id);
      if (issue?.members.delete(member) && !issue.members.size) active.delete(id);
    };
    const snapshotAll = Effect.sync(() => Array.from(active.values(), snapshot));
    function track<A, E, R>(member: symbol, key: DiResourceIssueKey, operation: Effect.Effect<A, E, R>) {
      const { boundary, provider, resource, operation: name } = key;
      const id = JSON.stringify([boundary, provider, resource, name]);
      return Effect.onExit(operation, (exit) =>
        Effect.suspend(() => {
          if (closed) return Effect.void;
          if (Exit.isSuccess(exit)) {
            clear(id, member);
            return Effect.void;
          }
          if (Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
          const existing = active.get(id);
          if (existing) {
            existing.members.add(member);
            existing.failures++;
            return Effect.void;
          }
          const issue: Incident = {
            key: { boundary, provider, resource, operation: name },
            members: new Set([member]),
            failures: 1,
          };
          active.set(id, issue);
          // The host owns delivery; a failed request must not cancel the notification.
          const notify = Effect.andThen(
            Effect.sleep(collectFor),
            Effect.suspend(() => (active.get(id) === issue ? subscriber(snapshot(issue)) : Effect.void)),
          );
          return Effect.asVoid(Effect.forkIn(Effect.interruptible(notify), scope));
        }),
      );
    }
    const retire = (member: symbol) =>
      Effect.sync(() => {
        for (const id of active.keys()) clear(id, member);
      });
    return { track, retire, snapshot: snapshotAll };
  });
}

export type DiResourceIssues = Effect.Success<ReturnType<typeof makeDiResourceIssues>>;
