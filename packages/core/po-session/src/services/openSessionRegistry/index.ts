import type { RegistryOpenSession } from '@agimon-ai/po-contract/registry';
import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { Path } from 'effect';

import { assertOpenSessionRecord, parseRecord } from './openSessionRecords';

export type { OpenSessionRecord } from '@agimon-ai/po-core/history';

type Fence = Pick<RegistryOpenSession, 'generation' | 'revision'>;
type Input = OpenSessionRecord & Partial<Fence> & { coordinatorSessionId?: string };
type Entry = Readonly<Input & Fence>;
type Patch = Partial<Pick<OpenSessionRecord, 'name' | 'summary'>>;
interface Sessions {
  list(): Promise<readonly RegistryOpenSession[]>;
  get(id: string): Promise<RegistryOpenSession | null>;
  create(row: RegistryOpenSession): Promise<boolean>;
  update(row: RegistryOpenSession, expected: Fence): Promise<boolean>;
  remove(id: string, expected: Fence): Promise<boolean>;
}
export interface OpenSessionRegistryOptions {
  onNotice?: (message: string) => void;
}
export type OpenSessionRegistry = ReturnType<typeof createOpenSessionRegistry>;

function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const part of Object.values(value)) freeze(part);
  }
  return value;
}

function encode(entry: Entry, homeScope: string): RegistryOpenSession {
  const { generation, revision, ...recovery } = entry;
  const {
    sessionId,
    workspaceId,
    parentSessionId,
    coordinatorSessionId,
    cwd,
    groupingRoot,
    repoRoot,
    groups,
    appliedProfile,
    summary,
  } = entry;
  return {
    homeScope,
    sessionId,
    generation,
    revision,
    workspaceId,
    parentSessionId,
    coordinatorSessionId,
    cwd,
    groupingRoot,
    repoRoot,
    groups: groups ?? [],
    appliedProfile,
    summary,
    assistantId: entry.bot ? sessionId : undefined,
    assistantRevision: entry.botRevision,
    recovery,
    createdAt: Date.parse(entry.createdAt),
    updatedAt: Date.now(),
  };
}

export function createOpenSessionRegistry(
  path: Pick<Path.Path, 'isAbsolute'>,
  options: OpenSessionRegistryOptions = {},
) {
  let store: Sessions | undefined;
  let homeScope: string;
  let generation = Date.now();
  const entries = new Map<string, Entry>();
  let snapshot: readonly Entry[] | undefined;
  const indexes = {
    workspaceId: new Map<string, Set<string>>(),
    parentSessionId: new Map<string, Set<string>>(),
    coordinatorSessionId: new Map<string, Set<string>>(),
  };
  const writes = new Map<string, Promise<void>>();
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; patch: Patch; generation: number }>();
  const failures = new Map<string, unknown>();
  function ready() {
    if (!store) throw new Error('Open sessions not hydrated');
    return store;
  }
  function decode(row: RegistryOpenSession, scope: string): Entry {
    const data = parseRecord(row.recovery, path.isAbsolute);
    if (row.homeScope !== scope || !data || data.sessionId !== row.sessionId)
      throw new Error('Invalid open session recovery: ' + row.sessionId);
    return freeze({
      ...data,
      generation: row.generation,
      revision: row.revision,
      ...(row.coordinatorSessionId ? { coordinatorSessionId: row.coordinatorSessionId } : {}),
    });
  }
  function publish(id: string, next?: Entry) {
    const previous = entries.get(id);
    for (const key of ['workspaceId', 'parentSessionId', 'coordinatorSessionId'] as const) {
      const before = previous?.[key],
        after = next?.[key];
      if (before === after) continue;
      const index = indexes[key];
      if (before) {
        const ids = index.get(before);
        ids?.delete(id);
        if (!ids?.size) index.delete(before);
      }
      if (after) {
        const ids = index.get(after) ?? new Set<string>();
        ids.add(id);
        index.set(after, ids);
      }
    }
    if (next) {
      entries.set(id, next);
      generation = Math.max(generation, next.generation);
    } else entries.delete(id);
    snapshot = undefined;
    failures.delete(id);
  }
  function indexed(key: keyof typeof indexes, value: string) {
    ready();
    return Object.freeze(Array.from(indexes[key].get(value) ?? [], (id) => entries.get(id)!));
  }
  function serialize<T>(id: string, work: () => Promise<T>): Promise<T> {
    const result = (writes.get(id) ?? Promise.resolve()).then(work);
    function done() {
      if (writes.get(id) === tail) writes.delete(id);
    }
    const tail = result.then(done, done);
    writes.set(id, tail);
    return result;
  }
  function discard(id: string) {
    const queued = pending.get(id);
    if (queued) {
      clearTimeout(queued.timer);
      pending.delete(id);
    }
  }
  async function reconcile(id: string) {
    const row = await ready().get(id);
    discard(id);
    publish(id, row ? decode(row, homeScope) : undefined);
  }
  function flush(id: string) {
    const queued = pending.get(id);
    if (!queued) return;
    clearTimeout(queued.timer);
    return serialize(id, async () => {
      const active = pending.get(id);
      if (active?.timer !== queued.timer) return;
      pending.delete(id);
      const current = entries.get(id);
      if (current?.generation !== queued.generation) return;
      const next = freeze({ ...current, ...active.patch, revision: current.revision + 1 });
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (await ready().update(encode(next, homeScope), current)) publish(id, next);
          else await reconcile(id);
          return;
        } catch (error) {
          options.onNotice?.(
            JSON.stringify({ event: 'open_session_summary_failed', sessionId: id, attempt, error: String(error) }),
          );
          if (attempt === 3) failures.set(id, error);
        }
      }
    });
  }
  return {
    get hydrated() {
      return !!store;
    },
    complete: () => !!store,
    async hydrate(sessions: Sessions, scope: string) {
      const rows = (await sessions.list()).map((row) => decode(row, scope));
      if (store) throw new Error('Open sessions already hydrated');
      for (const row of rows) publish(row.sessionId, row);
      homeScope = scope;
      store = sessions;
    },
    list() {
      ready();
      return (snapshot ??= Object.freeze([...entries.values()]));
    },
    get(id: string) {
      ready();
      return entries.get(id);
    },
    byWorkspace: (value: string) => indexed('workspaceId', value),
    byParent: (value: string) => indexed('parentSessionId', value),
    byCoordinator: (value: string) => indexed('coordinatorSessionId', value),
    /** A supplied commit owns the transaction and must resolve only after it commits. */
    async add(input: Input, commit?: (next: RegistryOpenSession, previous?: RegistryOpenSession) => Promise<boolean>) {
      const db = ready();
      assertOpenSessionRecord(path.isAbsolute, input);
      const record = structuredClone(input);
      const id = record.sessionId;
      const captured = entries.get(id);
      return serialize(id, async () => {
        const current = entries.get(id);
        if (captured?.generation !== current?.generation) return false;
        if (current && record.generation !== undefined && current.generation !== record.generation) return false;
        const queued = pending.get(id);
        const base = { ...record };
        if (current) {
          if (record.name === captured?.name) base.name = queued?.patch.name ?? current.name;
          if (record.summary === captured?.summary)
            base.summary = queued && 'summary' in queued.patch ? queued.patch.summary : current.summary;
        }
        const next = freeze({
          ...base,
          generation: current?.generation ?? ++generation,
          revision: (current?.revision ?? 0) + 1,
        });
        if (!parseRecord(next, path.isAbsolute) || !Number.isFinite(Date.parse(next.createdAt)))
          throw new Error('Invalid open session');
        const row = encode(next, homeScope);
        if (
          commit
            ? !(await commit(row, current && encode(current, homeScope)))
            : !(current ? await db.update(row, current) : await db.create(row))
        ) {
          if (commit) return false;
          await reconcile(id);
          return false;
        }
        if (queued && pending.get(id) === queued) discard(id);
        publish(id, next);
        return true;
      });
    },
    /** Missing sessions are a no-op, including skipping the transaction callback. */
    async remove(id: string, commit?: (entry: Entry) => Promise<boolean>) {
      const db = ready();
      const captured = entries.get(id);
      return serialize(id, async () => {
        const current = entries.get(id);
        if (!current) return;
        if (
          current.generation !== captured?.generation ||
          !(await (commit ? commit(current) : db.remove(id, current)))
        ) {
          if (!commit) await reconcile(id);
          throw new Error('Open session removal conflict: ' + id);
        }
        discard(id);
        publish(id);
      });
    },
    patchSummary(id: string, patch: Patch) {
      ready();
      const current = entries.get(id);
      if (!current) return;
      const queued = pending.get(id);
      pending.set(id, {
        generation: current.generation,
        patch: { ...queued?.patch, ...patch },
        timer:
          queued?.timer ??
          setTimeout(() => {
            void flush(id);
          }, 100),
      });
    },
    async drain() {
      while (pending.size || writes.size) {
        for (const id of pending.keys()) void flush(id);
        await Promise.all(writes.values());
      }
      if (failures.size) throw new AggregateError(failures.values(), 'Open session summary flush failed');
    },
  };
}
