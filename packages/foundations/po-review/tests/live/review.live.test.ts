/**
 * Opt-in live check of the review.base prompt (rule reviews, the review guard and lint review through the
 * po/lint-review alias) on the fast tier. Two phases, so any host that can call the model can run it:
 *   PO_LIVE_MODEL=provider/id PO_LIVE_DIR=/tmp/x PO_LIVE_PHASE=dump  -> writes requests-review.json
 *   (call the model for each request: system prompt, JSON input, JSON schema; save answers-review.json as
 *    { "<request id>": <parsed JSON answer or null> })
 *   PO_LIVE_MODEL=provider/id PO_LIVE_DIR=/tmp/x PO_LIVE_PHASE=check -> validates and prints counts
 * Each case runs with no override and with a sample append override.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { describe, expect, it } from 'vitest';

import { historyResultError } from '../../src/services/review';
import { reviewPromptRequest, type ReviewPromptContext } from '../../src/services/review/prompts';

const model = process.env.PO_LIVE_MODEL;
const dir = process.env.PO_LIVE_DIR ?? '';
const phase = process.env.PO_LIVE_PHASE;
const limits = { resultTool: 'return_result', maxFindings: 20, maxMessage: 500, maxReads: 8 };
const context: ReviewPromptContext = {
  tools: 'none',
  history: false,
  scored: false,
  last: false,
  maxFindings: 20,
  maxMessage: 500,
  maxReads: 8,
};
const rules = [
  {
    id: 'code.no-console',
    severity: 'error',
    prose: 'Source code must not call console.log. Use the injected logger instead.',
  },
  {
    id: 'code.no-todo',
    severity: 'warn',
    prose: 'Source code must not contain TODO comments. Track the work as a task instead.',
  },
];
const clean = [
  'export function add(a: number, b: number): number {\n  return a + b;\n}',
  'export const greet = (name: string, logger: Logger) => logger.info("hello " + name);',
  '/** Sums every value. */\nexport function total(values: readonly number[]) {\n  return values.reduce((sum, value) => sum + value, 0);\n}',
  'export class Counter {\n  #count = 0;\n  increment() {\n    this.#count += 1;\n    return this.#count;\n  }\n}',
  'export async function load(fs: FileSystem, path: string) {\n  const text = await fs.readText(path);\n  return JSON.parse(text) as unknown;\n}',
];
const broken: [string, string][] = [
  ['export function add(a: number, b: number) {\n  console.log(a, b);\n  return a + b;\n}', 'code.no-console'],
  ['// TODO: handle negative numbers\nexport const abs = (n: number) => (n < 0 ? -n : n);', 'code.no-todo'],
  ['export function save(data: string) {\n  console.log("saving", data);\n}', 'code.no-console'],
  ['export function parse(text: string) {\n  // TODO remove this fallback\n  return text.trim();\n}', 'code.no-todo'],
  ['export class Store {\n  set(key: string) {\n    console.log(key);\n  }\n}', 'code.no-console'],
];
const variants = {
  none: {},
  append: { 'review.base': { mode: 'append' as const, template: 'Keep each message short and concrete.' } },
};
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ruleId', 'message'],
        properties: {
          ruleId: { type: 'string', enum: rules.map((rule) => rule.id) },
          message: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
    },
  },
};

describe.skipIf(!model || !dir || !phase)('review.base live', () => {
  it('dumps requests or checks answers against the bars', async () => {
    const cases = [
      ...clean.map((text, index) => ({ key: 'clean-' + index, text, expected: undefined as string | undefined })),
      ...broken.map(([text, rule], index) => ({ key: 'broken-' + index, text, expected: rule })),
    ];
    const requests: { id: string; system: string; input: string; schema: unknown }[] = [];
    for (const [variant, overrides] of Object.entries(variants)) {
      const service = createModelPromptService({
        layers: {
          read: async () => ({ host: { path: 'h', hash: '', overrides } }),
          write: async () => undefined,
        } as never,
        writable: true,
      });
      const composed = await service.compose(reviewPromptRequest(context, limits), context);
      for (const item of cases)
        requests.push({
          id: variant + ':' + item.key,
          system: composed.text,
          input: JSON.stringify({
            subject: 'lint.code',
            phase: 'after',
            facts: { path: 'src/example.ts', origin: 'agent' },
            text: item.text,
            rules: rules.map(({ id, prose }) => ({ id, rule: prose })),
          }),
          schema,
        });
    }
    if (phase === 'dump') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'requests-review.json'), JSON.stringify(requests, null, 2));
      return;
    }
    const answers = JSON.parse(readFileSync(join(dir, 'answers-review.json'), 'utf8')) as Record<string, unknown>;
    const report: Record<string, { valid: number; cleanFalse: number; brokenRight: number }> = {};
    for (const variant of Object.keys(variants)) {
      const counts = { valid: 0, cleanFalse: 0, brokenRight: 0 };
      for (const item of cases) {
        const answer = answers[variant + ':' + item.key];
        if (historyResultError(answer, rules as never, false) !== undefined) continue;
        counts.valid += 1;
        const findings = (answer as { findings: { ruleId: string }[] }).findings;
        if (!item.expected && findings.length > 0) counts.cleanFalse += 1;
        if (item.expected && findings.some((finding) => finding.ruleId === item.expected)) counts.brokenRight += 1;
      }
      report[variant] = counts;
    }
    process.stdout.write('[review.base live ' + model + '] ' + JSON.stringify(report) + '\n');
    for (const counts of Object.values(report)) {
      expect(counts.valid).toBeGreaterThanOrEqual(9);
      expect(counts.cleanFalse).toBe(0);
      expect(counts.brokenRight).toBeGreaterThanOrEqual(4);
    }
  });
});
