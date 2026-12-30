import type { PoHeadlessCapabilitySnapshot, PoHeadlessRegistration } from '@agimon-ai/po-core/headless';
import { Cause, Effect, Exit } from 'effect';

import { PROFILE_MEMORY_NAMESPACE_SOURCE } from '../../constants/profileMemory';
import { PROFILE_SKILL_SETTLE_TIMEOUT_MS as SETTLE_TIMEOUT_MS } from '../../constants/profileSkills';
import { ProfileUnavailableError } from '../../dataTypes/profileResolutionErrors';
import type { ProfileSkillPublisher, ProfileSkillPublisherOptions } from './type';

export type { ProfileSkillPublisher, ProfileSkillPublisherOptions } from './type';

/** Every skill name declared in the session, active or not, except the ones this publisher owns. */
export function takenSkillNames(
  snapshot: PoHeadlessCapabilitySnapshot,
  published: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    snapshot.capabilities
      .filter(
        (entry) =>
          entry.kind === 'skill' && !(entry.source === PROFILE_MEMORY_NAMESPACE_SOURCE && published.has(entry.name)),
      )
      .map((entry) => entry.name),
  );
}

/**
 * Registers the selected profile's skills as session skills, and replaces them when the profile or its skills
 * change. A name another package declares is skipped, so a profile skill never shadows a repository or plugin one.
 */
export function publishProfileSkills(options: ProfileSkillPublisherOptions): ProfileSkillPublisher {
  const { agent, store, log } = options;
  let profile: string | undefined;
  let key: string | undefined;
  let registrations = new Map<string, PoHeadlessRegistration>();
  // Set when a sync met a selection mid-transition; the selection being applied calls the listener again.
  let pending = true;
  const lifetime = new AbortController();
  let queue = Promise.resolve();

  const clear = () => {
    for (const registration of registrations.values()) registration.dispose();
    registrations = new Map();
  };

  const sync = (next: string | undefined): Promise<void> =>
    (queue = queue
      .then(async () => {
        if (lifetime.signal.aborted) return;
        const skills = next === undefined ? [] : await store.list(next);
        const nextKey = `${next ?? ''}\n${skills.map((skill) => `${skill.name}@${skill.revision}`).join('\n')}`;
        if (lifetime.signal.aborted || (nextKey === key && !pending)) return;
        const snapshot = agent.inspectCapabilities();
        if (!snapshot.ready) {
          pending = true;
          return;
        }
        const taken = takenSkillNames(snapshot, new Set(registrations.keys()));
        pending = false;
        profile = next;
        key = nextKey;
        // Each registration queues its own reselection; the listener below finds nothing changed and returns.
        clear();
        for (const skill of skills) {
          if (taken.has(skill.name)) {
            log(`Profile skill ${skill.name} is not published: another skill in this session has that name.`);
            continue;
          }
          registrations.set(
            skill.name,
            agent.registerResource({
              kind: 'skill',
              name: skill.name,
              description: skill.description,
              path: skill.path,
              // Read when the agent opens it; a removed file reads empty, which the host treats as unavailable.
              read: async () => (next === undefined ? '' : ((await store.read(next, skill.name)) ?? '')),
            }),
          );
        }
      })
      .catch((error: unknown) => {
        pending = true;
        log('Profile skills could not be published.', error);
      }));

  const stopSelection = agent.subscribeSelection((selection) =>
    selection.profile !== profile || pending ? sync(selection.profile) : undefined,
  );
  const stopStore = store.subscribe((changed) => {
    if (changed === agent.context.selection.profile) void sync(changed);
  });
  void sync(agent.context.selection.profile);

  return {
    published: () => new Set(registrations.keys()),
    async settle() {
      if (lifetime.signal.aborted) return;
      const queued = queue;
      const waitForDispatchReady = agent.awaitDispatchReady;
      const exit = await options.invocation.runExit(
        Effect.gen(function* () {
          yield* Effect.promise(() => queued);
          if (waitForDispatchReady !== undefined) {
            yield* Effect.tryPromise({
              try: (signal) => waitForDispatchReady({ signal }),
              catch: (cause) =>
                new ProfileUnavailableError({ message: 'Profile dispatch readiness wait failed.', cause }),
            }).pipe(
              Effect.timeoutOption(SETTLE_TIMEOUT_MS),
              // Documented fallback: readiness is best effort. A failed or slow wait still publishes pending skills below.
              Effect.catch(() => Effect.void),
            );
            if (!lifetime.signal.aborted && pending) {
              yield* Effect.promise(() => sync(agent.context.selection.profile));
            }
          }
        }),
        { signal: lifetime.signal },
      );
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw Cause.squash(exit.cause);
    },
    dispose: () => {
      lifetime.abort();
      stopSelection();
      stopStore();
      clear();
    },
  };
}
