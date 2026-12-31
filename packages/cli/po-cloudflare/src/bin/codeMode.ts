import type { PoIsolateRequest } from '@agimon-ai/po-core/platform';
import { DurableObject } from 'cloudflare:workers';

import { quickJsRunner } from '../composition/isolate';
import type { IsolateBridge } from '../composition/isolateBridge';
import { loadQuickJs } from '../composition/quickjs';

// Instantiate at Worker startup. Hand the instance to one object only, never share guest memory across sessions.
let initial: Awaited<ReturnType<typeof loadQuickJs>> | undefined = await loadQuickJs().catch(() => undefined);

export default {
  // Cloudflare requires an event handler even for private RPC deployments.
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
};

export interface CodeModeCall
  extends IsolateBridge, Pick<PoIsolateRequest, 'source' | 'guestSources' | 'memoryLimitBytes'> {
  deadline: number;
  cancelled(): Promise<boolean>;
  finish?(): Promise<void>;
}

/** Bound directly by the session Worker. Only the WASM cache survives between calls. */
export class CodeModeObject extends DurableObject {
  readonly #execute = quickJsRunner(async () => {
    const ready = initial;
    initial = undefined;
    return ready ?? loadQuickJs();
  });

  async run(call: CodeModeCall) {
    const controller = new AbortController();
    const watching = call.cancelled().then(
      (aborted) => {
        if (aborted) controller.abort();
      },
      () => controller.abort(),
    );
    const diagnostics: string[] = [];
    let uncaught: { origin: 'host' | 'script'; index?: number } | undefined;
    try {
      const result = await this.#execute(
        {
          source: call.source,
          guestSources: call.guestSources,
          memoryLimitBytes: call.memoryLimitBytes,
          deadlineMs: Math.max(0, call.deadline - Date.now()),
          signal: controller.signal,
          onDiagnostic: (message) => diagnostics.push(message),
          onUncaught(origin, token) {
            if (origin === 'script') uncaught = { origin };
            else if (typeof token === 'number') uncaught = { origin, index: token };
          },
        },
        call,
      );
      return { result, diagnostics, uncaught };
    } finally {
      // Settle the reverse RPC before returning. Older callers settle it after receiving the result.
      if (call.finish) {
        await call.finish();
        await watching;
      }
    }
  }
}
