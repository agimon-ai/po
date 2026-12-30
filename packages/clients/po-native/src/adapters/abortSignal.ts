interface ModernAbortSignal {
  throwIfAborted?: () => void;
}

interface AbortSignalStatics {
  any?: (signals: AbortSignal[]) => AbortSignal;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('This operation was aborted.'), { name: 'AbortError' });
}

/**
 * React Native installs AbortSignal from the `abort-controller` polyfill, which predates
 * `throwIfAborted()` and `AbortSignal.any()`. The session protocol and chord contexts call
 * both, so without them every cancellable session command fails with "undefined is not a function".
 *
 * ponytail: the polyfill's abort() drops its reason, so a combined signal reports a generic
 * AbortError. Replace the polyfill's AbortController too if a caller ever needs the reason.
 */
export function installAbortSignalExtensions(): void {
  const prototype = AbortSignal.prototype as AbortSignal & ModernAbortSignal;
  if (typeof prototype.throwIfAborted !== 'function') {
    prototype.throwIfAborted = function throwIfAborted(this: AbortSignal) {
      if (this.aborted) throw abortError(this);
    };
  }
  const statics = AbortSignal as typeof AbortSignal & AbortSignalStatics;
  if (typeof statics.any !== 'function') {
    statics.any = (signals) => {
      const controller = new AbortController();
      for (const signal of signals) {
        if (signal.aborted) {
          controller.abort(signal.reason);
          return controller.signal;
        }
        signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
      }
      return controller.signal;
    };
  }
}
