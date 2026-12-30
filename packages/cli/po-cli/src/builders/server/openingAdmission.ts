import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';

export type OpeningCapability = NonNullable<Awaited<ReturnType<NonNullable<HeadlessSessionHost['prepareAdmission']>>>>;

/** One transient rendezvous per exclusive wake. Never retains a prompt or a session host after retirement. */
export function createOpeningAdmissions() {
  type Entry = { generation: number; capability: OpeningCapability; current: () => boolean };
  const opening = new Map<string, Entry>();
  const waiting = new Map<string, Set<() => void>>();
  const read = (id: string) => {
    const entry = opening.get(id);
    return entry?.current() ? entry : undefined;
  };
  return {
    publish(id: string, entry: Entry) {
      if (!entry.current()) throw new Error('Session opening superseded.');
      const previous = read(id);
      if (previous) throw new Error('Session already admitting.');
      opening.set(id, entry);
      for (const notify of waiting.get(id) ?? []) notify();
      return () => {
        if (opening.get(id) === entry) opening.delete(id);
      };
    },
    read,
    async join(id: string, live: Promise<unknown>, signal: AbortSignal) {
      signal.throwIfAborted();
      const existing = read(id);
      if (existing) return existing;
      const listeners = waiting.get(id) ?? new Set<() => void>();
      waiting.set(id, listeners);
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => resolve();
      listeners.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      try {
        await Promise.race([promise, live]);
        signal.throwIfAborted();
        return read(id);
      } finally {
        signal.removeEventListener('abort', wake);
        listeners.delete(wake);
        if (!listeners.size) waiting.delete(id);
      }
    },
  };
}
