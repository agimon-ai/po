import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';
export default defineHook(
  Effect.map(root.tag, (routine) => ({
    name: 'routine-check-in',
    description: 'Reconcile applied profile routines and show remaining verified work.',
    event: 'before_agent_start' as const,
    async handle({ systemPrompt }: Readonly<Record<string, unknown>>) {
      const guidance = await routine.checkIn();
      return guidance
        ? { systemPrompt: `${typeof systemPrompt === 'string' ? systemPrompt : ''}\n\n${guidance}` }
        : undefined;
    },
  })),
);
