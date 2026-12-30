// Session ids here are host-qualified. A binding token, not a timestamp, owns readiness.
const bindings = new Map<string, object>();
const readers = new Map<string, Set<(live: boolean) => void>>();

export function bindPanelReads(sessionId: string): () => void {
  const token = {};
  bindings.set(sessionId, token);
  for (const read of readers.get(sessionId) ?? []) read(true);
  return () => {
    if (bindings.get(sessionId) !== token) return;
    bindings.delete(sessionId);
    for (const read of readers.get(sessionId) ?? []) read(false);
  };
}

/** Mount only for visible demand. Subscribe before the first GET, including on rebind. */
export function watchPanelReads(
  sessionId: string,
  subscribe: () => (() => void) | undefined,
  read: (signal: AbortSignal, live: boolean) => void,
): () => void {
  let controller: AbortController | undefined;
  let release: (() => void) | undefined;
  const stop = () => {
    controller?.abort();
    release?.();
    release = undefined;
  };
  const start = (live: boolean) => {
    stop();
    if (!live && controller) return;
    controller = new AbortController();
    if (live) release = subscribe();
    read(controller.signal, live);
  };
  const listeners = readers.get(sessionId) ?? new Set();
  readers.set(sessionId, listeners);
  listeners.add(start);
  start(bindings.has(sessionId));
  return () => {
    listeners.delete(start);
    if (!listeners.size) readers.delete(sessionId);
    stop();
  };
}
