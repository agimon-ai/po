import { checkSnapshot } from '../lintExecution';
import type { SessionReviewOptions, SessionReviewRuntime } from './type';

/** Node rule plugins may read local build inputs; do not mount their hooks on edge hosts. */
export async function createSessionReview(options: SessionReviewOptions): Promise<SessionReviewRuntime> {
  const unsupported = (): never => {
    throw new Error('po-lint is unsupported on this host. Use a Node Po server.');
  };
  let edits = new AbortController();
  return {
    hooks: [],
    async restore() {
      // The edge runtime does not persist a review journal.
    },
    async observeChanges() {
      edits.abort(new Error('Lint blocked: workspace changed.'));
      edits = new AbortController();
    },
    async check(input, signal) {
      const host = 'lintExecution' in options && options.lintExecution?.();
      if (!host) return unsupported();
      const lifetime = AbortSignal.any([signal, options.signal, edits.signal]);
      const result = await checkSnapshot(host, input, lifetime);
      lifetime.throwIfAborted();
      if (host !== options.lintExecution?.()) throw new Error('Lint blocked: execution binding changed.');
      return result;
    },
    patterns: async () => unsupported(),
    reviewPending: async () => unsupported(),
    status: unsupported,
    reload: async () => unsupported(),
    view: async () => unsupported(),
    request: async () => unsupported(),
    publishView() {},
    listActiveWork: () => [],
    dispose() {
      edits.abort();
    },
  };
}
