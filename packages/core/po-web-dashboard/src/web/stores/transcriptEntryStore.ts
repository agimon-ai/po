import type { TranscriptEntryBridge } from '@agimon-ai/po-core/web';

interface Reader {
  sessionId: string;
  visible: Set<string>;
  unavailable: Set<string>;
  requests: ReadonlyMap<string, string | undefined>;
  focus: (entryId: string) => Promise<boolean>;
}

let active: Reader | undefined;
const listeners = new Set<() => void>();
export function notifyTranscriptEntries() {
  for (const listener of listeners) listener();
}
export function attachTranscriptReader(reader: Reader) {
  active = reader;
  notifyTranscriptEntries();
  return () => {
    if (active === reader) {
      active = undefined;
      notifyTranscriptEntries();
    }
  };
}
export function resolveTranscriptRequest(requests: Reader['requests'], requestId: string) {
  let match: string | undefined;
  for (const [entry, id] of requests)
    if (id === requestId) {
      if (match !== undefined) return undefined;
      match = entry;
    }
  return match;
}
export const transcriptEntry: TranscriptEntryBridge = {
  subscribe(_sessionId, _id, listener) {
    const notify = () => listener();
    listeners.add(notify);
    return () => listeners.delete(notify);
  },
  resolve(sessionId, requestId) {
    if (active?.sessionId !== sessionId) return undefined;
    const id = resolveTranscriptRequest(active.requests, requestId);
    // A verified receipt is not enough when its card could not mount. Keep Activity editable.
    return id && active.unavailable.has(id) && !active.visible.has(id) ? undefined : id;
  },
  isVisible(sessionId, entryId) {
    return active?.sessionId === sessionId && active.visible.has(entryId);
  },
  focus(sessionId, entryId) {
    return active?.sessionId === sessionId && active.requests.has(entryId)
      ? active.focus(entryId)
      : Promise.resolve(false);
  },
};
