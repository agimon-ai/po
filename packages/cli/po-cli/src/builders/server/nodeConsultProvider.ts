import type { ConnectionAccess } from '@agimon-ai/po-core/headlessProtocol';

type Provider = NonNullable<NonNullable<ConnectionAccess['collaboration']>['nodeConsult']>;
type Entry = Parameters<Provider['commit']>[2];
type Turn = Awaited<ReturnType<Provider['assistantTurns']>>[number];

/** Only supplied by a Node host with an exclusive session writer. No session harness or memory access. */
export interface NodeConsultHost {
  /** Resolve an actor-authorized, immutable profile snapshot and its stateless model capability. */
  grant(
    sessionId: string,
    actorId: string,
    profileId: string,
    version: string,
  ): Promise<
    | {
        defaultProfileId: string;
        profileId: string;
        version: string;
        name: string;
        systemPrompt: string;
        current(): boolean;
        complete(input: {
          systemPrompt: string;
          messages: readonly { role: 'user' | 'assistant'; content: string }[];
          tools: readonly never[];
          signal: AbortSignal;
        }): Promise<{ stopReason: string; text: string }>;
      }
    | undefined
  >;
  assistantTurns: Provider['assistantTurns'];
  read: Provider['read'];
  /** Serializable session transaction. Roll back both writes on throw. Append bypasses memory extraction. */
  transaction(
    sessionId: string,
    write: (tx: { receipt(id: string): Entry | undefined; put(entry: Entry): void; append(turn: Turn): void }) => void,
  ): Promise<void>;
}

type Grant = NonNullable<Awaited<ReturnType<NodeConsultHost['grant']>>>;

/** Host-only configuration. Never populated from a session request or the launch catalog. */
export interface NodeConsultPolicy {
  readonly storage: Omit<NodeConsultHost, 'grant'>;
  readonly snapshots: readonly Readonly<
    Omit<Grant, 'defaultProfileId' | 'current'> & {
      sessionId: string;
      actorId: string;
      authorized(): boolean;
    }
  >[];
  /** Undefined when the session is no longer eligible or its default cannot be verified. */
  defaultProfile(sessionId: string): string | undefined;
}

export function bindNodeConsultHost(policy: NodeConsultPolicy): NodeConsultHost {
  const { storage } = policy;
  const snapshots = policy.snapshots.map((snapshot) => Object.freeze({ ...snapshot }));
  return {
    read: (session, id) => storage.read(session, id),
    assistantTurns: (session, ids) => storage.assistantTurns(session, ids),
    transaction: (session, write) => storage.transaction(session, write),
    async grant(sessionId, actorId, profileId, version) {
      if (![sessionId, actorId, profileId, version].every((value) => value.trim().length > 0)) return;
      const matches = snapshots.filter(
        (entry) =>
          entry.sessionId === sessionId &&
          entry.actorId === actorId &&
          entry.profileId === profileId &&
          entry.version === version,
      );
      const snapshot = matches[0];
      if (!snapshot || matches.length !== 1 || !snapshot.systemPrompt.trim()) return;
      const defaultProfileId = policy.defaultProfile(sessionId);
      if (!defaultProfileId?.trim() || profileId === defaultProfileId) return;
      const current = () => snapshot.authorized() === true && policy.defaultProfile(sessionId) === defaultProfileId;
      if (!current()) return;
      const { name, systemPrompt, complete } = snapshot;
      return { profileId, version, name, systemPrompt, complete, current, defaultProfileId };
    },
  };
}
export function createNodeConsultProvider(host: NodeConsultHost): Provider {
  return {
    read: (session, id) => host.read(session, id),
    assistantTurns: (session, ids) => host.assistantTurns(session, ids),
    async resolve(session, actor, profileId, version) {
      const grant = await host.grant(session, actor, profileId, version);
      if (
        !grant ||
        grant.defaultProfileId === profileId ||
        grant.profileId !== profileId ||
        grant.version !== version ||
        !grant.current()
      )
        return;
      const { name, systemPrompt } = grant;
      if (!name.trim() || /[\r\n[\]]/u.test(name + version)) return;
      const current = () =>
        grant.current() &&
        grant.profileId === profileId &&
        grant.version === version &&
        grant.defaultProfileId !== profileId;
      return {
        profileId,
        version,
        name,
        current,
        async run({ message, turns, signal }) {
          signal.throwIfAborted();
          if (!current()) throw Error('Consult grant changed.');
          const result = await grant.complete({
            systemPrompt,
            messages: [
              ...turns.map(({ text }) => ({ role: 'assistant' as const, content: text })),
              { role: 'user', content: message },
            ],
            tools: [],
            signal,
          });
          signal.throwIfAborted();
          if (result.stopReason !== 'stop' || !current()) throw Error('Consult incomplete.');
          return result.text;
        },
      };
    },
    commit(session, previous, next, current, answer) {
      return host.transaction(session, (tx) => {
        const stored = tx.receipt(next.operationId);
        if (
          !current() ||
          stored?.status !== previous ||
          (stored && (stored.actorId !== next.actorId || stored.payloadDigest !== next.payloadDigest)) ||
          (next.status === 'completed') !== (answer !== undefined)
        )
          throw Error('Consult conflict.');
        tx.put(next);
        if (answer !== undefined) tx.append({ lane: 'assistant', id: next.operationId, text: answer });
        if (!current()) throw Error('Consult access changed.');
      });
    },
  };
}
