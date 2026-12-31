import type { PoCodemodeCall, PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Result, Schema } from 'effect';

import { WakeScheduleParametersSchema } from '../../schemas/wakeSchedule';
import type { WakeNamespaceOptions, WakePlanner } from './type';

const MINUTE_MS = 60_000;

/** The `wake.schedule` receipt. Replaces any earlier planned wake. */
export async function scheduleSelfWake(plan: WakePlanner, input: unknown) {
  const decoded = Schema.decodeUnknownResult(WakeScheduleParametersSchema, { onExcessProperty: 'error' })(input);
  if (Result.isFailure(decoded))
    throw new Error('Provide inMinutes (5 to 10080) and a prompt of 1 to 4000 characters.');
  const prompt = decoded.success.prompt.trim();
  if (!prompt) throw new Error('The prompt is blank.');
  const planned = await plan(decoded.success.inMinutes * MINUTE_MS, prompt, 'agent');
  if (!planned) throw new Error('Only a trusted assistant session can schedule its own wake.');
  const details = { scheduled: planned.written, at: new Date(planned.at).toISOString() };
  return {
    content: [
      { type: 'text' as const, text: `Wake scheduled for ${details.at}. It replaces any earlier planned wake.` },
    ],
    details,
  };
}

const DECLARATIONS = `declare const wake: {
  /**
   * Wake this trusted assistant session once, inMinutes from now (5 to 10080), with prompt as the message you receive.
   * Replaces any earlier planned wake. at is an ISO time.
   */
  schedule(input: { inMinutes: number; prompt: string }): Promise<{ scheduled: boolean; at: string }>;
};`;

/** The main agent's own next nudge. */
export function createWakeNamespace(options: WakeNamespaceOptions): PoCodemodeNamespace {
  const now = options.now ?? Date.now;
  return {
    name: 'wake',
    // One private nudge to this same session later: session state only.
    access: { caller: 'main', effect: 'session' },
    summary: 'Plan this trusted assistant session’s next wake: one durable, private nudge to your future self.',
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('The wake namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      return {
        schedule: async (input: unknown) => {
          const started = now();
          const base = {
            name: 'wake.schedule',
            args: JSON.parse(JSON.stringify(input ?? {})) as Record<string, unknown>,
          };
          try {
            run.signal.throwIfAborted();
            if (disposed) throw new Error('This exec run has ended. Nothing changed.');
            if (run.caller !== 'main') throw new Error('Only the main agent plans its own wake.');
            const result: NonNullable<PoCodemodeCall['result']> = await scheduleSelfWake(options.plan, input);
            run.record?.({ ...base, tool: base.name, ok: true, ms: now() - started, result });
            return JSON.parse(JSON.stringify(result.details)) as { scheduled: boolean; at: string };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            run.record?.({
              ...base,
              tool: base.name,
              ok: false,
              ms: now() - started,
              error: message,
              result: { content: [{ type: 'text', text: message }] },
            });
            throw error instanceof Error ? error : new Error(message);
          }
        },
      };
    },
  };
}
