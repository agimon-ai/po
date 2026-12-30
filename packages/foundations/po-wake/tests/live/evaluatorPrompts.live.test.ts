/**
 * Opt-in live check of the wake check prompts on the fast tier. Two phases:
 *   PO_LIVE_MODEL=provider/id PO_LIVE_DIR=/tmp/x PO_LIVE_PHASE=dump|check
 * dump writes requests-wake.json ({ id, system, input }); answers-wake.json maps id to { text }.
 * The conversation the fork would see is given as JSON input. check decodes every answer with the real
 * validators and requires 9 of 10 valid per variant.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PO_INTELLIGENCE_SCHEMA_VERSION, type SteeringPacket } from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import { decodeSteeringDecision, parseWakeDecision } from '../../src/schemas/wakeDecision';
import { PLANNED_WAKE_ID, steeringEvaluationPromptRequest } from '../../src/services/steeringPrompt';
import { buildWakeEvaluationPrompt } from '../../src/services/wakeEvaluator';

const model = process.env.PO_LIVE_MODEL;
const dir = process.env.PO_LIVE_DIR ?? '';
const phase = process.env.PO_LIVE_PHASE;
const NOW = Date.parse('2026-12-21T00:00:00.000Z');
const FUTURE = '2099-01-01T00:00:00.000Z';
const bounds = { minPeriodMs: 60_000, maxPeriodMs: 3_600_000 };
const packet: SteeringPacket = {
  version: PO_INTELLIGENCE_SCHEMA_VERSION,
  packetId: 'pkt:1',
  sessionGeneration: 'gen:1',
  authorityFingerprint: 'auth:1',
  partitionKey: 'part:1',
  lane: 'private',
  state: 'actionable',
  collectedAt: '2026-12-20T23:55:00.000Z',
  validUntil: FUTURE,
  directions: [],
  signals: [],
  guidance: [],
  opportunities: [],
  suppressions: [],
  inspections: [],
  degradedContributors: [],
};
const ctx = {
  now: NOW,
  lane: 'private',
  partitionKey: 'part:1',
  authorityFingerprint: 'auth:1',
  sessionGeneration: 'gen:1',
  permittedDestinations: ['session:main'],
  evidence: [],
  // The prompt lists due work under host ids such as due:1; the host checks them again before the hand-over.
  hostRefs: new Set(['due:1', PLANNED_WAKE_ID]),
} as never;
const due = [
  { id: 'task:daily-report', source: 'tasks', title: 'Send the daily report', due: true, dueSince: NOW - 600_000 },
];
const conversations = [
  ['person: please send the daily report every morning', 'assistant: will do'],
  ['person: please send the daily report every morning', "assistant: sent today's report", 'person: thanks'],
  ['person: stop the daily report until I say so'],
  ['person: what is the weather', 'assistant: sunny'],
  ['person: send the report, and ask me before you include numbers', 'assistant: should I include numbers?'],
];
const variants = {
  none: {},
  append: {
    'wake.steering': { mode: 'append' as const, template: 'Keep the action short.' },
    'wake.legacy': { mode: 'append' as const, template: 'Keep the action short.' },
  },
};

describe.skipIf(!model || !dir || !phase)('wake prompts live', () => {
  it('dumps requests or checks answers with the real validators', async () => {
    const requests: { id: string; system: string; input: string; kind: 'steering' | 'legacy' }[] = [];
    for (const [variant, overrides] of Object.entries(variants)) {
      const service = createModelPromptService({
        layers: {
          read: async () => ({ host: { path: 'h', hash: '', overrides } }),
          write: async () => undefined,
        } as never,
        writable: true,
      });
      for (const [index, conversation] of conversations.entries()) {
        const steering = index % 2 === 0;
        const input = {
          slot: 'reminder' as const,
          now: NOW,
          maxTurns: 4,
          timeoutMs: 30_000,
          ...bounds,
          records: due as never,
        };
        let system: string;
        if (steering) {
          const request = steeringEvaluationPromptRequest({ ...input, packet });
          system = (await service.compose(request.definition, request.context)).text;
        } else {
          const plain = buildWakeEvaluationPrompt(input);
          const { WAKE_LEGACY_PROMPT } = await import('../../src/services/wakeEvaluator');
          system = (
            await service.compose(
              { ...WAKE_LEGACY_PROMPT, locked: () => plain.slice(plain.indexOf('### Trust')) },
              {
                slot: 'reminder',
                hasDue: true,
                hasPlanned: false,
                coordinationAllowed: false,
                attempt: 0,
                maxAttempts: 0,
              },
            )
          ).text;
        }
        requests.push({
          id: variant + ':' + index,
          system,
          input: JSON.stringify({ conversation }),
          kind: steering ? 'steering' : 'legacy',
        });
      }
    }
    if (phase === 'dump') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'requests-wake.json'), JSON.stringify(requests, null, 2));
      return;
    }
    const answers = JSON.parse(readFileSync(join(dir, 'answers-wake.json'), 'utf8')) as Record<
      string,
      { text?: string } | null
    >;
    const report: Record<string, number> = {};
    for (const request of requests) {
      const variant = request.id.split(':')[0]!;
      const text = answers[request.id]?.text;
      const result =
        typeof text === 'string'
          ? request.kind === 'steering'
            ? decodeSteeringDecision(text, ctx, bounds)
            : parseWakeDecision(text, bounds)
          : { ok: false as const, error: 'no answer' };
      const ok = result.ok;
      if (!result.ok)
        process.stdout.write('[wake live] ' + request.id + ' ' + request.kind + ': ' + result.error + '\n');
      report[variant] = (report[variant] ?? 0) + (ok ? 1 : 0);
    }
    process.stdout.write(
      '[wake live ' + model + '] valid per variant of ' + conversations.length + ': ' + JSON.stringify(report) + '\n',
    );
    // 9 of 10 valid across both variants (5 each).
    expect(Object.values(report).reduce((sum, value) => sum + value, 0)).toBeGreaterThanOrEqual(9);
  });
});
