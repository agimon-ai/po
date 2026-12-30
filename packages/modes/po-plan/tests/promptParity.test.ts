import { describe, expect, it } from 'vitest';

import { buildFlavorPlanningPrompt, buildPlanModeBasePrompt, type PlanHostCapabilities } from '../src/exports/prompts';
import { PLAN_SERVER_CAPABILITIES } from '../src/services/planServerSession';

const PLANS_DIRECTORY = '/private/plans';

/** Assemble the way both hosts do: the shared base block, then the flavor block. */
function assemble(capabilities: PlanHostCapabilities): string {
  return [buildPlanModeBasePrompt(PLANS_DIRECTORY, capabilities), buildFlavorPlanningPrompt('normal')].join('\n\n');
}

function sentencesOf(prompt: string): string[] {
  return prompt
    .split('\n')
    .flatMap((line) => line.split(/(?<=\.)\s+/u))
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

describe('plan mode prompt parity', () => {
  it.each([['server', PLAN_SERVER_CAPABILITIES]] as const)(
    'states each %s planning instruction exactly once',
    (_host, capabilities) => {
      const sentences = sentencesOf(assemble(capabilities));

      expect(sentences.filter((sentence, index) => sentences.indexOf(sentence) !== index)).toEqual([]);
    },
  );
});
