import type { RegistryRequest, RegistryResponse, RegistryOperation } from '@agimon-ai/po-contract/registry';
import type { RegistryDispatch } from '@agimon-ai/po-core/server';

type SessionOperation = Extract<RegistryOperation, `session/${string}`>;
type Session = RegistryResponse<'session/list'>['sessions'][number];
interface SessionIndex {
  list(): readonly Session[];
  get(sessionId: string): Session | undefined;
}

function view({ sessionId, workspaceId, generation, name }: Session): Session {
  return { sessionId, workspaceId, generation, name: name.slice(0, 1024) };
}
function conflict(): never {
  throw Object.assign(new Error('Session changed.'), { code: 'PO_REGISTRY_CONFLICT' });
}

/** Host control sees only the public session identity, never recovery state or paths. */
export function sessionRegistryDispatch(
  index: () => SessionIndex,
  close: (id: string) => Promise<boolean>,
): RegistryDispatch<SessionOperation> {
  const pending = new Map<string, Promise<{ closed: boolean }>>();
  const handlers: { [O in SessionOperation]: (input: RegistryRequest<O>) => Promise<RegistryResponse<O>> } = {
    async 'session/get'({ sessionId }) {
      const row = index().get(sessionId);
      return { session: row ? view(row) : null };
    },
    async 'session/list'({ cursor }) {
      const rows = index().list();
      const start = cursor ? rows.findIndex((row) => row.sessionId === cursor) + 1 : 0;
      if (cursor && !start) conflict();
      const sessions = rows.slice(start, start + 100).map(view);
      return start + 100 < rows.length ? { sessions, cursor: sessions[99]!.sessionId } : { sessions };
    },
    async 'session/close'({ sessionId, generation }) {
      const current = index().get(sessionId);
      if (!current) return { closed: true };
      if (generation !== current.generation) conflict();
      const key = JSON.stringify([sessionId, generation]);
      const prior = pending.get(key);
      if (prior) return prior;
      const operation = close(sessionId).then((closed) => ({ closed }));
      pending.set(key, operation);
      try {
        return await operation;
      } finally {
        pending.delete(key);
      }
    },
  };
  return (op, input) => handlers[op](input);
}
