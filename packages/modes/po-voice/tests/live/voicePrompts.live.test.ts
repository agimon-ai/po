/**
 * Opt-in live check of voice.correction and voice.admission on the fast tier. Two phases:
 *   PO_LIVE_MODEL=provider/id PO_LIVE_DIR=/tmp/x PO_LIVE_PHASE=dump|check
 * dump writes requests-voice.json ({ id, system, input, maxTokens }); answers-voice.json maps id to { text }.
 * check parses every answer with the real parsers and requires 9 of 10 valid per prompt and variant.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { describe, expect, it } from 'vitest';

import { parseCorrections, VOICE_CORRECTION_PROMPT } from '../../src/services/commandCorrection';
import { parseDecision, VOICE_ADMISSION_PROMPT } from '../../src/services/transcriptAdmission';

const model = process.env.PO_LIVE_MODEL;
const dir = process.env.PO_LIVE_DIR ?? '';
const phase = process.env.PO_LIVE_PHASE;

const context = {
  tasks: ['Fix the Po wake check', 'Review the Liquid prompts'],
  modes: ['goal', 'help'],
  pendingQuestions: ['Should Po run the live tests?'],
};
const corrections = [
  'open goal mode for poe',
  'review the liquid prompts task',
  'yes run the live tests',
  'stop',
  'fix the poe wake check now',
];
const admissions = [
  { transcript: 'can you also check the review guard', narration: undefined, overlap: false },
  {
    transcript: 'the review guard is now on the fast tier',
    narration: 'The review guard is now on the fast tier.',
    overlap: true,
  },
  { transcript: '', narration: undefined, overlap: false },
  { transcript: 'wait stop that and open the settings', narration: 'I am opening the plan now.', overlap: false },
  { transcript: 'thanks', narration: undefined, overlap: false },
];
const variants = {
  none: {},
  append: {
    'voice.correction': { mode: 'append' as const, template: 'Prefer no correction over a guess.' },
    'voice.admission': { mode: 'append' as const, template: 'Prefer admitting clear speech.' },
  },
};

function assessment(item: (typeof admissions)[number]) {
  return {
    transcript: item.transcript,
    residualText: item.transcript,
    narrationOverlap: item.overlap,
    narrationSimilarity: item.overlap ? 0.95 : 0.05,
    score: item.overlap ? 0.2 : 0.8,
    matchedGuards: [],
    evidence: [],
  };
}

describe.skipIf(!model || !dir || !phase)('voice prompts live', () => {
  it('dumps requests or checks answers with the real parsers', async () => {
    const requests: { id: string; system: string; input: string; maxTokens: number }[] = [];
    for (const [variant, overrides] of Object.entries(variants)) {
      const service = createModelPromptService({
        layers: {
          read: async () => ({ host: { path: 'h', hash: '', overrides } }),
          write: async () => undefined,
        } as never,
        writable: true,
      });
      const correction = (await service.compose(VOICE_CORRECTION_PROMPT, {})).text;
      const admission = (await service.compose(VOICE_ADMISSION_PROMPT, {})).text;
      corrections.forEach((transcript, index) =>
        requests.push({
          id: variant + ':correction-' + index,
          system: correction,
          input: JSON.stringify({ version: 1, transcript, context }),
          maxTokens: 256,
        }),
      );
      admissions.forEach((item, index) =>
        requests.push({
          id: variant + ':admission-' + index,
          system: admission,
          input: JSON.stringify({
            version: 1,
            ...assessment(item),
            ...(item.narration ? { narration: item.narration } : {}),
            context,
          }),
          maxTokens: 192,
        }),
      );
    }
    if (phase === 'dump') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'requests-voice.json'), JSON.stringify(requests, null, 2));
      return;
    }
    const answers = JSON.parse(readFileSync(join(dir, 'answers-voice.json'), 'utf8')) as Record<
      string,
      { text?: string } | null
    >;
    const report: Record<string, { correction: number; admission: number }> = {};
    for (const variant of Object.keys(variants)) {
      const counts = { correction: 0, admission: 0 };
      corrections.forEach((transcript, index) => {
        const text = answers[variant + ':correction-' + index]?.text;
        if (typeof text !== 'string') return;
        try {
          parseCorrections(text, transcript, context);
          counts.correction += 1;
        } catch {}
      });
      admissions.forEach((item, index) => {
        const text = answers[variant + ':admission-' + index]?.text;
        if (typeof text !== 'string') return;
        try {
          parseDecision(text, {
            assessment: assessment(item) as never,
            ...(item.narration ? { narrationText: item.narration } : {}),
            context,
          });
          counts.admission += 1;
        } catch {}
      });
      report[variant] = counts;
    }
    process.stdout.write('[voice live ' + model + '] ' + JSON.stringify(report) + '\n');
    // 9 of 10 answers valid across both prompts of each variant.
    for (const counts of Object.values(report)) expect(counts.correction + counts.admission).toBeGreaterThanOrEqual(9);
  });
});
