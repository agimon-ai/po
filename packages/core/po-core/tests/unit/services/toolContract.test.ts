import { Type } from 'typebox';
import { describe, expect, it } from 'vitest';

import type { PoHeadlessExecutionContext, PoHeadlessTool } from '../../../src/schemas/headlessSession';
import { assertToolContract } from '../../../src/services/toolContract';
import { trimToolText, forModel } from '../../../src/services/toolOutput';

const context = { cwd: '/repo', repoRoot: '/repo', sessionId: 's1' } as PoHeadlessExecutionContext;
const parameters = Type.Object({ lines: Type.Number() }, { additionalProperties: false });
const BUDGET = 1_000;

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');
}

function tool(overrides: Partial<PoHeadlessTool<typeof parameters>> = {}): PoHeadlessTool<typeof parameters> {
  return {
    name: 'fixture',
    description: 'Fixture tool.',
    parameters,
    async execute(_id, input, signal, _update, execution) {
      signal?.throwIfAborted();
      const full = lines(input.lines);
      const text = forModel(execution) ? trimToolText({ text: full, maxChars: BUDGET, retain: 'head' }).text : full;
      return { content: [{ type: 'text', text }], details: undefined };
    },
    ...overrides,
  };
}

describe('assertToolContract', () => {
  it('passes a tool that follows the convention', async () => {
    const report = await assertToolContract(tool(), {
      context,
      oversized: { args: { lines: 500 }, modelBudgetChars: BUDGET, fullMarker: 'line 500' },
    });
    expect(report.oversized).toBe(true);
    expect(report.directChars).toBeLessThanOrEqual(BUDGET);
    expect(report.codemodeChars).toBeGreaterThan(BUDGET);
  });

  it('passes a bounded-output tool', async () => {
    await expect(
      assertToolContract(tool(), { context, args: { lines: 1 }, boundedOutput: 'one line' }),
    ).resolves.toMatchObject({
      oversized: false,
    });
  });

  it('rejects an open parameter schema', async () => {
    const open = Type.Object({ lines: Type.Number() });
    await expect(
      assertToolContract(tool({ parameters: open as never }), { context, args: { lines: 1 }, boundedOutput: 'x' }),
    ).rejects.toThrow(/closed schema/u);
  });

  it('rejects a tool that ignores an aborted signal', async () => {
    const ignores = tool({
      async execute() {
        return { content: [{ type: 'text', text: 'ok' }], details: undefined };
      },
    });
    await expect(assertToolContract(ignores, { context, args: { lines: 1 }, boundedOutput: 'x' })).rejects.toThrow(
      /abort/u,
    );
  });

  it('rejects a tool that never trims direct output', async () => {
    const untrimmed = tool({
      async execute(_id, input, signal) {
        signal?.throwIfAborted();
        return { content: [{ type: 'text', text: lines(input.lines) }], details: undefined };
      },
    });
    await expect(
      assertToolContract(untrimmed, { context, oversized: { args: { lines: 500 }, modelBudgetChars: BUDGET } }),
    ).rejects.toThrow(/direct trim/u);
  });

  it('rejects a tool that trims for code mode too', async () => {
    const always = tool({
      async execute(_id, input, signal) {
        signal?.throwIfAborted();
        return {
          content: [
            { type: 'text', text: trimToolText({ text: lines(input.lines), maxChars: BUDGET, retain: 'head' }).text },
          ],
          details: undefined,
        };
      },
    });
    await expect(
      assertToolContract(always, { context, oversized: { args: { lines: 500 }, modelBudgetChars: BUDGET } }),
    ).rejects.toThrow(/code mode/u);
  });

  it('rejects a tool that detects code mode from the call id', async () => {
    const byId = tool({
      async execute(id, input, signal, _update, execution) {
        signal?.throwIfAborted();
        const full = lines(input.lines);
        const direct = forModel(execution) && id !== 'codemode';
        return {
          content: [
            { type: 'text', text: direct ? trimToolText({ text: full, maxChars: BUDGET, retain: 'head' }).text : full },
          ],
          details: undefined,
        };
      },
    });
    await expect(
      assertToolContract(byId, { context, oversized: { args: { lines: 500 }, modelBudgetChars: BUDGET } }),
    ).rejects.toThrow(/call id/u);
  });

  it('rejects a tool that reads invocation from its arguments', async () => {
    const spoofable = tool({
      async execute(_id, input, signal, _update, execution) {
        signal?.throwIfAborted();
        const full = lines(input.lines);
        const fromArgs = (input as { invocation?: { surface?: string } }).invocation?.surface === 'codemode';
        return {
          content: [
            {
              type: 'text',
              text:
                forModel(execution) && !fromArgs
                  ? trimToolText({ text: full, maxChars: BUDGET, retain: 'head' }).text
                  : full,
            },
          ],
          details: undefined,
        };
      },
    });
    await expect(
      assertToolContract(spoofable, { context, oversized: { args: { lines: 500 }, modelBudgetChars: BUDGET } }),
    ).rejects.toThrow(/spoof/u);
  });

  it('rejects a context that already carries invocation', async () => {
    await expect(
      assertToolContract(tool(), {
        context: { ...context, invocation: { surface: 'codemode' } },
        args: { lines: 1 },
        boundedOutput: 'x',
      }),
    ).rejects.toThrow(/fixtures/u);
  });
});
