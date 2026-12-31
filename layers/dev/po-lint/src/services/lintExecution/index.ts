import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, Schema } from 'effect';

import { COVERAGE_MESSAGE, COVERAGE_RULE_ID } from '../../constants/coverage';
import { ReviewFailure } from '../../dataTypes/reviewErrors';
import { requestSchema, resultSchema, snapshotSchema } from '../../schemas/lintExecution';
import type { EvalResult, Violation } from '../../types/vibeLint';
import { reviewIO, runReview } from '../reviewLimiter';
import type { LintExecution } from './type';

const timeoutMs = 15_000;
// safety-cap: bound isolated lint subprocess response
const LINT_OUTPUT_SAFETY_BYTES = 256 * 1024;

async function evaluate(host: LintExecution, input: unknown, signal: AbortSignal): Promise<EvalResult> {
  const request = Schema.decodeUnknownResult(requestSchema, { onExcessProperty: 'error' })(input);
  if (request._tag === 'Failure') throw new Error('Lint blocked: invalid or unbounded request.');
  const { files, mode } = request.success;
  const snapshot = Schema.decodeUnknownResult(snapshotSchema, { onExcessProperty: 'error' })(
    await host.snapshot({ files: [...files], mode }, signal),
  );
  signal.throwIfAborted();
  if (snapshot._tag === 'Failure') throw new Error('Lint unsupported: unrecognized snapshot or rule configuration.');
  const plan = snapshot.success;
  let violations: Violation[];
  if (plan.tier === 'portable') {
    if (mode !== 'preflight') throw new Error('Lint unsupported: coverage only supports preflight.');
    const covered = new Set(plan.includes);
    violations = files
      .filter((file) => !covered.has(file))
      .map((file) => ({
        file,
        severity: plan.severity,
        ruleId: COVERAGE_RULE_ID,
        message: COVERAGE_MESSAGE,
      }));
  } else {
    if (!host.execute) throw new Error('Lint blocked: isolated execution unavailable.');
    const response = await host.execute(
      {
        ...plan,
        operation: 'lint-plugin',
        files: [...files],
        mode,
        timeoutMs,
        maxOutputBytes: LINT_OUTPUT_SAFETY_BYTES,
      },
      signal,
    );
    signal.throwIfAborted();
    const parsed = Schema.decodeUnknownResult(resultSchema, { onExcessProperty: 'error' })(response);
    if (parsed._tag === 'Failure') throw new Error('Lint blocked: invalid or incomplete project response.');
    const result = parsed.success;
    if (
      result.snapshotId !== plan.snapshotId ||
      result.revision !== plan.revision ||
      result.configHash !== plan.configHash ||
      result.rulesHash !== plan.rulesHash ||
      result.mode !== mode ||
      result.filesReviewed.length !== files.length ||
      !files.every((file) => result.filesReviewed.includes(file)) ||
      result.violations.some((item) => !files.includes(item.file)) ||
      new TextEncoder().encode(JSON.stringify(result)).length > LINT_OUTPUT_SAFETY_BYTES
    ) {
      throw new Error('Lint blocked: mismatched, partial or oversized project response.');
    }
    violations = result.violations;
  }
  return { filesReviewed: files, violations, summary: 'Lint findings: ' + violations.length };
}

/** Always take a fresh snapshot. Bound even an unresponsive provider and forward cancellation to its job. */
export async function checkSnapshot(
  host: LintExecution,
  input: unknown,
  lifetime: AbortSignal,
  invocation?: typeof PoInvocation.Service,
): Promise<EvalResult> {
  const deadline = new AbortController();
  const signal = AbortSignal.any([lifetime, deadline.signal]);
  signal.throwIfAborted();
  const result = await runReview(
    reviewIO((interrupt) => evaluate(host, input, AbortSignal.any([signal, interrupt]))).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => {
          const error = new Error('Lint blocked: timeout.');
          deadline.abort(error);
          return Effect.fail(new ReviewFailure({ cause: error, message: error.message }));
        },
      }),
    ),
    invocation,
    signal,
  );
  signal.throwIfAborted();
  return result;
}
