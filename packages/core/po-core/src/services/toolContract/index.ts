import type { Static, TSchema } from 'typebox';
import { Value } from 'typebox/value';

import type { PoHeadlessToolResult } from '../../schemas/headlessContent';
import type { PoHeadlessExecutionContext, PoHeadlessTool } from '../../schemas/headlessSession';
import { codemodeToolContext } from '../toolOutput';
import type { ToolContractFixtures, ToolContractReport } from './type';

export type { ToolContractFixtures, ToolContractReport } from './type';

/** Default code-mode safety cap: the captured-output limit code mode already enforces (2 MiB). */
export const TOOL_CONTRACT_SAFETY_CHARS = 2 * 1024 * 1024;

const OMISSION = /\bomitted\b|\btruncat/iu;
function fail(tool: string, check: string, detail: string): never {
  throw new Error(`assertToolContract(${tool}): ${check}: ${detail}`);
}

function resultText(result: PoHeadlessToolResult): string {
  return result.content
    .flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
    .join('\n');
}

function marksOmission(result: PoHeadlessToolResult, text: string): boolean {
  if (OMISSION.test(text)) return true;
  const details = result.details;
  if (details === null || typeof details !== 'object') return false;
  const record = details as Record<string, unknown>;
  return record['truncated'] === true || (record['truncation'] !== undefined && record['truncation'] !== null);
}

/**
 * Checks one direct tool against the shared output convention, framework-neutral (throws on the first failure):
 * 1. the parameter schema is closed, so arguments cannot carry extra fields such as `invocation`;
 * 2. an already-aborted signal stops the call (rejects or returns `isError`);
 * 3. a direct call (`invocation` absent) trims oversized output within the model budget with an explicit marker;
 * 4. a code-mode call (`codemodeToolContext`) skips model trimming and returns full data within the safety cap;
 * 5. arguments cannot spoof `invocation`: the schema rejects it and the call still trims as a direct call;
 * 6. `toolCallId: 'codemode'` without `context.invocation` still trims as a direct call.
 * Tools whose output is small by construction pass `boundedOutput` with the reason instead of `oversized`.
 */
export async function assertToolContract<TParameters extends TSchema>(
  tool: PoHeadlessTool<TParameters>,
  fixtures: ToolContractFixtures<TParameters>,
): Promise<ToolContractReport> {
  const name = tool.name;
  const context: PoHeadlessExecutionContext = fixtures.context;
  if (context.invocation !== undefined) fail(name, 'fixtures', 'context must be a direct call with invocation absent');
  if ((fixtures.oversized === undefined) === (fixtures.boundedOutput === undefined))
    fail(name, 'fixtures', 'pass exactly one of oversized or boundedOutput');
  const args = (fixtures.oversized?.args ?? fixtures.args) as Static<TParameters> | undefined;
  if (args === undefined) fail(name, 'fixtures', 'args is required with boundedOutput');

  // 1. Closed schema.
  const schema = tool.parameters as TSchema & { type?: unknown; additionalProperties?: unknown };
  if (schema.type !== 'object' || schema.additionalProperties !== false)
    fail(name, 'closed schema', 'parameters must be an object schema with additionalProperties: false');
  if (!Value.Check(tool.parameters, args)) fail(name, 'fixtures', 'args do not match the parameter schema');

  // 5a. Arguments cannot carry the host stamp.
  const spoofed = { ...(args as object), invocation: { surface: 'codemode' } } as Static<TParameters>;
  if (Value.Check(tool.parameters, spoofed)) fail(name, 'spoof', 'the schema accepts an invocation argument');

  // 2. Abort.
  if (fixtures.abortExempt === undefined) {
    const controller = new AbortController();
    controller.abort();
    const aborted = await tool.execute('contract-abort', args, controller.signal, undefined, context).then(
      (result) => result.isError === true,
      () => true,
    );
    if (!aborted) fail(name, 'abort', 'an aborted signal neither rejected nor returned isError');
  }

  const call = (toolCallId: string, input: Static<TParameters>, execution: PoHeadlessExecutionContext) =>
    tool.execute(toolCallId, input, new AbortController().signal, undefined, execution);

  if (fixtures.oversized === undefined) {
    // Small output still runs the same in both surfaces.
    await call('contract-direct', args, context);
    await call('contract-codemode', args, codemodeToolContext(context));
    return { tool: name, oversized: false, directChars: 0, codemodeChars: 0 };
  }
  const { modelBudgetChars, safetyCapChars = TOOL_CONTRACT_SAFETY_CHARS, fullMarker } = fixtures.oversized;

  // 3. Direct call trims once, within budget, with a marker.
  const direct = await call('contract-direct', args, context);
  const directText = resultText(direct);
  if (directText.length > modelBudgetChars)
    fail(name, 'direct trim', `${directText.length} chars exceeds the ${modelBudgetChars}-char model budget`);
  if (!marksOmission(direct, directText)) fail(name, 'direct trim', 'trimmed output has no omission marker');

  // 4. Code mode returns full data within the safety cap.
  const full = await call('contract-codemode', args, codemodeToolContext(context));
  const fullText = resultText(full);
  if (fullText.length > safetyCapChars)
    fail(name, 'code mode', `${fullText.length} chars exceeds the ${safetyCapChars}-char safety cap`);
  if (fullText.length <= directText.length)
    fail(name, 'code mode', 'code-mode output is not larger than the direct output; model trimming still applied');
  if (fullMarker !== undefined && !fullText.includes(fullMarker))
    fail(name, 'code mode', `full output is missing ${JSON.stringify(fullMarker)}`);

  // 5b. A spoofed argument that slipped past validation still trims as a direct call.
  const spoofText = resultText(await call('contract-spoof', spoofed, context).catch(() => direct));
  if (spoofText.length > modelBudgetChars) fail(name, 'spoof', 'an invocation argument disabled model trimming');

  // 6. Call-ID heuristics never select code mode.
  const byId = resultText(await call('codemode', args, context));
  if (byId.length > modelBudgetChars) fail(name, 'call id', "toolCallId 'codemode' disabled model trimming");

  return { tool: name, oversized: true, directChars: directText.length, codemodeChars: fullText.length };
}
