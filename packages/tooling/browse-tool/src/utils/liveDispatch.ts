/** Local, non-serializable fence. A queued extension request is NOT a fence. */
export interface LiveBrowseExecutionFence {
  check(): void;
  markDispatchStarted(): void;
}

/** One instance per action. Only the immediate physical command may be passed as step. */
export function liveDispatch(fence: LiveBrowseExecutionFence) {
  const check = fence.check.bind(fence);
  const started = fence.markDispatchStarted.bind(fence);
  let dispatchStarted = false;
  return async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      check();
      if (!dispatchStarted) {
        started();
        dispatchStarted = true;
      }
      const result = await step();
      check();
      return result;
    } catch (error) {
      if (dispatchStarted) throw new Error('uncertain');
      throw error;
    }
  };
}
