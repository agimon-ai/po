import type { PoIsolateService } from '@agimon-ai/po-core/platform';
import { env } from 'cloudflare:workers';

import type { CodeModeCall, CodeModeObject } from '../bin/codeMode';
import { bindGlobals, failure } from './isolateBridge';

/** The session owns all tools, approvals and original exception identities. Never retry a dispatched script. */
export function createSessionIsolate(objectId: string): PoIsolateService {
  return {
    abiVersion: 1,
    liveObjects: false,
    async run(request) {
      const { signal, source, guestSources, memoryLimitBytes, deadlineMs } = request;
      const aborted = failure('aborted', 'AbortError', 'The script was aborted');
      if (signal.aborted) return aborted;
      const deadline = Date.now() + deadlineMs;
      const bridge = bindGlobals(request);
      if ('ok' in bridge) return bridge;
      const originals: unknown[] = [];
      const cancellation = Promise.withResolvers<boolean>();
      const abort = () => cancellation.resolve(true);
      signal.addEventListener('abort', abort, { once: true });
      let active = true;
      try {
        const { PO_CODEMODE } = env as { PO_CODEMODE: { getByName(name: string): Pick<CodeModeObject, 'run'> } };
        const call: CodeModeCall = {
          source,
          guestSources,
          memoryLimitBytes,
          deadline,
          shapes: bridge.shapes,
          cancelled: () => cancellation.promise,
          async finish() {
            active = false;
            cancellation.resolve(false);
          },
          async invoke(id, args) {
            if (!active || signal.aborted || Date.now() >= deadline) throw new Error('Code Mode run ended');
            const reply = await bridge.invoke(id, args);
            if (!reply.error) return reply;
            // Match the isolate's bounded set of exception handles. Never serialize the thrown object.
            return {
              error: reply.error,
              original: originals.length < 64 ? originals.push(reply.original) - 1 : undefined,
            };
          },
        };
        const { result, diagnostics, uncaught } = await PO_CODEMODE.getByName(objectId).run(call);
        for (const message of diagnostics) request.onDiagnostic?.(message);
        if (signal.aborted) return aborted;
        if (uncaught?.origin === 'script') request.onUncaught?.('script', undefined);
        else if (uncaught?.index !== undefined && Object.hasOwn(originals, uncaught.index))
          request.onUncaught?.('host', originals[uncaught.index]);
        return result;
      } catch {
        if (signal.aborted) return aborted;
        return failure(
          'error',
          'CodeModeTransportError',
          'Code Mode lost its connection to the sandbox. The outcome is unknown. Check for completed writes before retrying. Use a smaller read-only call or a direct tool if available.',
        );
      } finally {
        active = false;
        signal.removeEventListener('abort', abort);
        cancellation.resolve(false);
      }
    },
  };
}
