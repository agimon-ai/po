import { Effect } from 'effect';

import type { AppliedRule, EvalResult, ResolvedConfig, ResolvedRule, Violation } from '../../types/vibeLint';
import { mergeViolations } from '../evalEngine';
import { filterByConfigIgnore } from '../fileFilter';
import { reviewIO, runReview, scopedCall } from '../reviewLimiter';
import { resolvedRuleIdentity } from '../ruleIdentity';
import type { CheckDependencies, CheckOptions } from './type';

/** Explicit-file variant of upstream CheckService: no shell enumeration or warning artifacts. */
export function runCheck(
  dependencies: CheckDependencies,
  files: string[],
  options: CheckOptions & Required<Pick<CheckOptions, 'path'>>,
): Promise<EvalResult> {
  const check = Effect.gen(function* () {
    const contexts: { file: string; config: ResolvedConfig }[] = [];
    const configs = yield* Effect.forEach(files, (file) => reviewIO(() => dependencies.configLoader.load(file)), {
      concurrency: 8,
    });
    for (const [index, file] of files.entries()) {
      const config = configs[index];
      if (filterByConfigIgnore(options.path, [file], config).length) contexts.push({ file, config });
    }
    const groups = new Map<
      string,
      { config: ResolvedConfig; boundaryId: string; boundaryName: string; files: string[] }
    >();
    const signatures = new Map<ResolvedConfig, string>();
    for (const { file, config } of contexts) {
      const boundary = dependencies.boundaryResolver.resolve(file, config.boundaries, config.configRoot);
      // A directory is only a scheduling key. It must never be presented as a service to the reviewer.
      const boundaryId = boundary?.boundaryId ?? options.path.dirname(file);
      const reviewer = options.reviewers?.get(file) ?? options;
      let signature = signatures.get(config);
      if (!signature) {
        signature = JSON.stringify(config, (_, value) => (value instanceof Map ? [...value] : value));
        signatures.set(config, signature);
      }
      const key = JSON.stringify([
        signature,
        boundary !== null,
        boundaryId,
        reviewer.configFingerprint,
        reviewer.policyIdentity,
        reviewer.modelReference,
        reviewer.timeoutMs,
        !!reviewer.completion,
      ]);
      const group = groups.get(key) ?? { config, boundaryId, boundaryName: boundary?.boundary ?? '', files: [] };
      group.files.push(file);
      groups.set(key, group);
    }

    const violations: Violation[] = [];
    const appliedRules = new Map<string, AppliedRule>();
    const degradedReasons: string[] = [];
    const boundaries = new Set<string>();
    const failedFiles = new Set<string>();
    const evaluations: Effect.Effect<EvalResult>[] = [];
    for (const group of groups.values()) {
      options.signal?.throwIfAborted();
      const rulesPerFile = new Map<string, Map<string, ResolvedRule>>();
      for (const file of group.files) {
        const rules = dependencies.ruleResolver.resolve(file, group.config);
        rulesPerFile.set(file, rules);
        for (const [ruleId, rule] of rules) {
          const identity = resolvedRuleIdentity(ruleId, rule);
          const existing = appliedRules.get(identity);
          if (existing) existing.appliesTo.push(file);
          else
            appliedRules.set(identity, {
              ruleId,
              severity: rule.severity,
              pluginName: rule.pluginName,
              rule: rule.definition.rule,
              rationale: rule.definition.rationale,
              options: rule.options,
              appliesTo: [file],
            });
        }
        if (options.mode !== 'rules') {
          const diagnostics = yield* reviewIO(() => dependencies.preflightChecker.check(file, group.config));
          for (const diagnostic of diagnostics) {
            violations.push({
              file,
              ruleId: diagnostic.ruleId,
              severity: diagnostic.severity,
              message: diagnostic.message,
            });
            if (diagnostic.failed) {
              failedFiles.add(file);
              degradedReasons.push(`${diagnostic.ruleId}: ${diagnostic.message}`);
            }
          }
        }
        if (options.mode === undefined || options.mode === 'full') {
          const boundary = dependencies.boundaryResolver.resolve(
            file,
            group.config.boundaries,
            group.config.configRoot,
          );
          for (const [ruleId, rule] of rules) {
            if (rule.definition.preflight || !rule.definition.check) continue;
            const result = yield* reviewIO(() =>
              Promise.resolve(
                rule.definition.check!(file, group.config.configRoot, {
                  boundary,
                  options: rule.options ?? {},
                }),
              ),
            ).pipe(Effect.catch((error) => Effect.succeed(error)));
            if (result instanceof Error) {
              const message = `Rule "${ruleId}" failed: ${result.message}`;
              violations.push({ file, ruleId, severity: 'error', message });
              failedFiles.add(file);
              degradedReasons.push(message);
            } else if (result) violations.push({ file, ruleId, severity: rule.severity, message: result });
          }
        }
      }
      if (options.skipLLM || options.mode === 'rules' || options.mode === 'preflight') continue;
      evaluations.push(
        Effect.scoped(
          Effect.gen(function* () {
            const parent = options.signal ?? AbortSignal.any([]);
            const reviewer = options.reviewers?.get(group.files[0]);
            const signal = reviewer?.timeoutMs
              ? AbortSignal.any([parent, AbortSignal.timeout(reviewer.timeoutMs * (reviewer.plan?.length ?? 1) + 1000)])
              : parent;
            return yield* scopedCall(signal, (request) =>
              dependencies.evaluate(
                group.files,
                rulesPerFile,
                {
                  configRoot: group.config.configRoot,
                  boundaryId: group.boundaryId,
                  boundaryName: group.boundaryName,
                },
                { ...options, ...reviewer, signal: request },
              ),
            ).pipe(
              Effect.catch((error) =>
                Effect.succeed<EvalResult>({
                  violations: [],
                  filesReviewed: group.files,
                  degraded: true,
                  summary: String(error.cause),
                }),
              ),
            );
          }),
        ),
      );
    }
    if (evaluations.length) {
      const results = yield* Effect.all(evaluations, { concurrency: 8 });
      for (const result of results) {
        violations.push(...result.violations);
        if (result.boundary) boundaries.add(result.boundary);
        if (result.degraded) {
          degradedReasons.push(result.degradedReason ?? result.summary);
          for (const file of result.failedFiles ?? result.filesReviewed) failedFiles.add(file);
        }
      }
    }
    const unique = mergeViolations(violations);
    // A background batch is one boundary; keep its name so a notice can say where the findings are.
    const [boundary] = boundaries.size === 1 ? boundaries : [];
    return {
      filesReviewed: contexts.map(({ file }) => file),
      violations: unique,
      summary:
        options.mode === 'rules'
          ? `Resolved ${appliedRules.size} rule(s).`
          : unique.length
            ? `Found ${unique.length} violation(s).`
            : degradedReasons.length
              ? 'Review incomplete.'
              : options.skipLLM
                ? 'No deterministic violations found. Code review disabled.'
                : 'No violations found.',
      appliedRules: [...appliedRules.values()],
      ...(boundary ? { boundary } : {}),
      ...(degradedReasons.length
        ? { failedFiles: [...failedFiles], degraded: true, degradedReason: [...new Set(degradedReasons)].join('; ') }
        : {}),
    };
  });
  return runReview(check, options.invocation, options.signal);
}
