import { Store } from '@tanstack/store';

let watch: ((sessionId: string) => () => void) | undefined;

/** Live transcript transport is supplied by the host, not owned by a view. */
export function bindDashboardTranscriptWatcher(watcher: (sessionId: string) => () => void): void {
  watch = watcher;
}

export function watchDashboardTranscript(sessionId: string): () => void {
  if (!watch) throw new Error('The dashboard transcript runtime has not started.');
  return watch(sessionId);
}

let readOnlyWatch: ((sessionId: string) => () => void) | undefined;

/** Never fall back to the interactive watcher, which can submit queued prompts. */
export function bindDashboardReadOnlyTranscriptWatcher(watcher: (sessionId: string) => () => void): void {
  readOnlyWatch = watcher;
}

export function watchDashboardTranscriptReadOnly(sessionId: string): () => void {
  if (!readOnlyWatch) throw new Error('The read-only dashboard transcript runtime has not started.');
  return readOnlyWatch(sessionId);
}

// A route can own a session while a different tab covers its conversation.
const visibleTranscripts = new Store<ReadonlyMap<symbol, string>>(new Map());

export function observeTranscriptViewport(sessionId: string, element: Element): () => void {
  const token = Symbol();
  let disposed = false;
  const update = (visible: boolean) => {
    if (disposed) return;
    visibleTranscripts.setState((current) => {
      if (current.has(token) === visible) return current;
      const next = new Map(current);
      if (visible) next.set(token, sessionId);
      else next.delete(token);
      return next;
    });
  };
  const observer =
    typeof IntersectionObserver === 'undefined'
      ? undefined
      : new IntersectionObserver((entries) => {
          for (const entry of entries) update(entry.isIntersecting);
        });
  if (observer) observer.observe(element);
  else update(true);
  return () => {
    observer?.disconnect();
    update(false);
    disposed = true;
  };
}

export function whenTranscriptVisible(sessionId: string, read: () => void): () => void {
  const check = () => {
    for (const id of visibleTranscripts.state.values()) {
      if (id !== sessionId) continue;
      subscription.unsubscribe();
      read();
      break;
    }
  };
  const subscription = visibleTranscripts.subscribe(check);
  check();
  return () => subscription.unsubscribe();
}
