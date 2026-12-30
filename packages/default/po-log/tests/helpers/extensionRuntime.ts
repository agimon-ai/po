import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import type { PiTelemetryExtensionOptions } from '../../src/types/piTelemetry';
import { createServerTelemetry } from './telemetryScope';

/** Adapts telemetry fixtures to the single native telemetry owner. */
function installTestRuntime(pi: ExtensionAPI, options: PiTelemetryExtensionOptions): () => Promise<void> {
  const runtime = createServerTelemetry(options);
  let dispose: Awaited<ReturnType<(typeof runtime.activities)[number]['start']>> | undefined;
  const disposeAll = async (): Promise<void> => {
    const current = dispose;
    dispose = undefined;
    await current?.();
  };
  const execution = (ctx: ExtensionContext): PoHeadlessExecutionContext =>
    ({
      cwd: ctx.cwd,
      environment: options.env ?? {},
      sessionId: ctx.sessionManager.getSessionId(),
      model: ctx.model,
      session: { readModelSettings: async () => ({ thinkingLevel: ctx.thinkingLevel ?? 'off' }) },
      client: { setStatus: () => {}, notify: () => {} },
    }) as unknown as PoHeadlessExecutionContext;
  for (const hook of runtime.hooks) {
    Reflect.apply(pi.on, pi, [
      hook.event,
      async (event: Record<string, unknown>, ctx: ExtensionContext) => {
        const current = execution(ctx);
        dispose ??= await runtime.activities[0]!.start(current);
        await hook.handle({ ...event, turnId: event.turnId ?? String(event.turnIndex) } as never, current);
        if (hook.event === 'session_shutdown') await disposeAll();
      },
    ]);
  }
  return disposeAll;
}

export function installTelemetryTestRuntime(
  pi: ExtensionAPI,
  options: PiTelemetryExtensionOptions = {},
): () => Promise<void> {
  return installTestRuntime(pi, options);
}
