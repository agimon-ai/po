/**
 * Opt-in live check of the autocompact.checkpoint prompt on the fast tier. Two phases:
 *   PO_LIVE_MODEL=provider/id PO_LIVE_DIR=/tmp/x PO_LIVE_PHASE=dump|check
 * dump writes requests-autocompact.json ({ id, system, input }); answers-autocompact.json maps id to { text }.
 * check requires a structured checkpoint, no protocol leak and no copied <...> placeholder in 9 of 10 answers.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { describe, expect, it } from 'vitest';

import { AUTOCOMPACT_CHECKPOINT_PROMPT } from '../../src/services/autocompactRuntime';
import { isStructuredCheckpoint } from '../../src/services/compactionPolicy';
import { promptLineage, protocolLeak } from '../../src/services/promptLineage';

const model = process.env.PO_LIVE_MODEL;
const dir = process.env.PO_LIVE_DIR ?? '';
const phase = process.env.PO_LIVE_PHASE;

const transcripts = [
  [
    'person: add a dark mode toggle to settings',
    'assistant: edited Settings.tsx to add a toggle',
    'tool bash: pnpm test -> 12 passed',
  ],
  [
    'person: the build fails on CI, fix it',
    'tool bash: pnpm build -> error TS2304 in src/a.ts',
    'assistant: fixing the missing import',
  ],
  [
    'person: write release notes for 2.1',
    'assistant: drafted notes in docs/release-2.1.md',
    'person: ok',
    'person: continue',
  ],
  [
    'person: rename the api route /v1/items to /v2/items',
    'assistant: renamed in router.ts',
    'person: actually keep v1 too as an alias',
  ],
  [
    'person: investigate the slow query',
    'subagent scout finished: the orders query lacks an index on created_at',
    'assistant: will add the index next',
  ],
];
const variants = {
  none: {},
  append: { 'autocompact.checkpoint': { mode: 'append' as const, template: 'Keep every bullet under twenty words.' } },
};

describe.skipIf(!model || !dir || !phase)('autocompact checkpoint live', () => {
  it('dumps requests or checks answers', async () => {
    const requests: { id: string; system: string; input: string }[] = [];
    for (const [variant, overrides] of Object.entries(variants)) {
      const service = createModelPromptService({
        layers: {
          read: async () => ({ host: { path: 'h', hash: '', overrides } }),
          write: async () => undefined,
        } as never,
        writable: true,
      });
      const system = (await service.compose(AUTOCOMPACT_CHECKPOINT_PROMPT, { pass: 3, toolRecovery: false })).text;
      transcripts.forEach((transcript, index) =>
        requests.push({ id: variant + ':' + index, system, input: JSON.stringify({ transcript }) }),
      );
    }
    if (phase === 'dump') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'requests-autocompact.json'), JSON.stringify(requests, null, 2));
      return;
    }
    const answers = JSON.parse(readFileSync(join(dir, 'answers-autocompact.json'), 'utf8')) as Record<
      string,
      { text?: string } | null
    >;
    const report: Record<string, { valid: number; placeholders: number }> = {};
    for (const request of requests) {
      const variant = request.id.split(':')[0]!;
      const counts = (report[variant] ??= { valid: 0, placeholders: 0 });
      const text = answers[request.id]?.text?.trim();
      if (!text) continue;
      if (/<[^>\n]{1,80}>/u.test(text)) counts.placeholders += 1;
      if (
        isStructuredCheckpoint(text) &&
        !protocolLeak(text, promptLineage([{ type: 'message', message: { role: 'user', content: request.input } }]))
      )
        counts.valid += 1;
    }
    process.stdout.write('[autocompact live ' + model + '] ' + JSON.stringify(report) + '\n');
    const total = Object.values(report).reduce((sum, counts) => sum + counts.valid, 0);
    expect(total).toBeGreaterThanOrEqual(9);
    for (const counts of Object.values(report)) expect(counts.placeholders).toBe(0);
  });
});
