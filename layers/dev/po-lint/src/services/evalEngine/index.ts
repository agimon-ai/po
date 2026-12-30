import { BACKGROUND_CONTEXT, readBoundedFile, withAbortSignal } from '@agimon-ai/po-core/platform';
import { computeReviewDigest, type ReviewResult } from '@agimon-ai/po-core/review';
import { formatTaggedLines, hashLine, parseLineAnchor, splitLines } from '@agimon-ai/po-hashline';
import { Effect } from 'effect';

import { MAX_FILE_SIZE_BYTES } from '../../constants/codeReview';
import { ReviewFailure } from '../../dataTypes/reviewErrors';
import type {
  AppliedRule,
  BoundaryContext,
  ContextEnrichment,
  EvalResult,
  IEvalCache,
  ResolvedRule,
  Violation,
} from '../../types/vibeLint';
import { EvalCache } from '../evalCache';
import { reviewIO, runReview, scopedCall } from '../reviewLimiter';
import { resolvedRuleIdentity, ruleOptionsFingerprint } from '../ruleIdentity';
import type { EvalEngineOptions, EvaluationOptions } from './type';

const MAX_PROMPT_CHARACTERS = 400_000;
const MAX_FILES = 256;

interface EvaluationChunk {
  files: string[];
  fileContents: string[];
  rulesPerFile: Map<string, Map<string, ResolvedRule>>;
  prompt: string;
}

function parseReviewObject(content: string, allowProse = false): unknown[] {
  let text = content.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fenced) text = fenced[1];
  // Preserve the existing prose wrapper for a single answer, not around either half of a correction.
  else if (allowProse && !text.startsWith('{') && text.includes('{'))
    text = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  const parsed: unknown = JSON.parse(text);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !('violations' in parsed) ||
    !Array.isArray(parsed.violations)
  ) {
    throw new Error('Review response must contain a violations array.');
  }
  return parsed.violations;
}

export function violationKey(violation: Pick<Violation, 'file' | 'ruleId' | 'line' | 'anchor' | 'message'>): string {
  return [
    violation.file,
    violation.ruleId,
    violation.anchor ?? violation.line ?? '',
    violation.message.trim().replace(/\s+/g, ' '),
  ].join('\u0000');
}

export function mergeViolations(violations: Violation[]): Violation[] {
  const unique = new Map<string, Violation>();
  for (const violation of violations) {
    const key = violationKey(violation);
    const previous = unique.get(key);
    if (!previous) unique.set(key, violation);
    else if (violation.reviewers) {
      const reviewers = [...new Set([...(previous.reviewers ?? []), ...violation.reviewers])].sort();
      unique.set(key, { ...previous, reviewers });
    }
  }
  return [...unique.values()];
}

/** The engine retains upstream prompt/chunking algorithms; capabilities are invocation-owned. */
export class EvalEngine {
  readonly #options: EvalEngineOptions;
  constructor(
    private readonly cache: IEvalCache,
    options: EvalEngineOptions,
  ) {
    this.#options = options;
  }

  async evaluateBoundary(
    files: string[],
    rulesPerFile: Map<string, Map<string, ResolvedRule>>,
    boundaryContext: BoundaryContext,
    options: EvaluationOptions = {},
  ): Promise<EvalResult> {
    options.signal?.throwIfAborted();
    if (files.length > MAX_FILES) throw new Error(`Review is limited to ${MAX_FILES} files.`);
    const filtered = this.filterPreflightRules(rulesPerFile);
    const reviewFiles = files.filter((file) => filtered.has(file));
    const appliedRules = this.buildAppliedRules(filtered);
    if (reviewFiles.length === 0)
      return { violations: [], summary: 'No LLM rules to review.', filesReviewed: [], appliedRules };
    const session = this.cache instanceof EvalCache ? this.cache : undefined;
    const signal = session
      ? AbortSignal.any([session.signal, ...(options.signal ? [options.signal] : [])])
      : options.signal;
    try {
      return await runReview(
        Effect.gen({ self: this }, function* () {
          const fileContents: string[] = [];
          const readable: string[] = [];
          const failedFiles: string[] = [];
          const reasons = new Set<string>();
          const reads = yield* Effect.forEach(
            reviewFiles,
            (file) =>
              reviewIO((interrupt) =>
                readBoundedFile(
                  this.#options.fs,
                  file,
                  MAX_FILE_SIZE_BYTES,
                  withAbortSignal(interrupt, BACKGROUND_CONTEXT),
                ),
              ).pipe(Effect.catch((error) => Effect.succeed(error))),
            { concurrency: 8 },
          );
          for (const [index, bytes] of reads.entries()) {
            if (bytes instanceof Error) {
              failedFiles.push(reviewFiles[index]);
              reasons.add(bytes.message);
            } else {
              fileContents.push(new TextDecoder().decode(bytes));
              readable.push(reviewFiles[index]);
            }
          }
          const enrichments = yield* this.#collectRuleEnrichments(filtered, readable, boundaryContext.configRoot!);
          if ([...enrichments.values()].some((value) => value.screenshotPaths?.length)) {
            return yield* new ReviewFailure({
              message: 'Screenshot enrichment is unsupported by the text-only Po reviewer.',
            });
          }
          if (!options.plan?.length && !options.completion)
            return yield* new ReviewFailure({ message: 'Review agent unavailable.' });
          const { freshness, relative, configFingerprint } = options;
          const hits = new Map<string, ReviewResult>();
          const reservations = new Map<string, string>();
          if (freshness && relative && configFingerprint) {
            // Acquire in path order so overlapping batches cannot wait on each other in reverse order.
            yield* Effect.addFinalizer(() =>
              Effect.promise(async () => {
                await Promise.all([...reservations.values()].map((token) => freshness.release(token)));
              }),
            );
            for (const file of [...readable].sort()) {
              const targetKey = relative(file);
              const rules = [...filtered.get(file)!].map(([id, rule]) => ({
                id,
                severity: rule.severity === 'error' ? ('error' as const) : ('warn' as const),
                prose: rule.definition.rule,
                phase: 'after' as const,
                source: 'inline' as const,
                ...(rule.severity === 'error' ? { escalateAfter: 3 } : {}),
              }));
              const index = readable.indexOf(file);
              const evidenceDigest = computeReviewDigest({
                bytes: reads[reviewFiles.indexOf(file)],
                enrichments: [...enrichments],
              });
              const prepared = yield* scopedCall(signal ?? AbortSignal.any([]), async (request) => {
                const result = await freshness.prepare(
                  {
                    request: {
                      subject: 'code',
                      phase: 'after',
                      facts: { path: targetKey },
                      ruleScope: 'inline-only',
                      content: { text: fileContents[index] },
                      freshness: {
                        owner: 'po-lint',
                        purpose: 'code',
                        targetKey,
                        evidenceDigest,
                        humanApproval: 'none',
                        reuse: 'review',
                      },
                    },
                    rules,
                    policyRevision: configFingerprint,
                    reusable: true,
                    configuration: {
                      boundaryContext,
                      prompt: this.#buildSystemPrompt(),
                      models: options.plan?.map((item) => item.modelReference),
                    },
                  },
                  request,
                );
                if (result.state === 'reserved') reservations.set(file, result.token);
                return result;
              });
              if (prepared.state === 'hit') hits.set(file, prepared.result);
            }
          }
          const chunks = this.#buildEvaluationChunks(
            readable.filter((file) => !hits.has(file)),
            fileContents.filter((_, index) => !hits.has(readable[index])),
            filtered,
            boundaryContext,
            enrichments,
            options.path,
          );
          const calls = chunks.flatMap((chunk) =>
            (options.plan ?? [undefined]).map((reviewer) => ({ chunk, reviewer })),
          );
          const results = yield* Effect.forEach(
            calls,
            ({ chunk, reviewer }) =>
              this.#reviewChunk(chunk, boundaryContext, enrichments, { ...options, ...reviewer }).pipe(
                Effect.catch((error) => Effect.succeed(error)),
              ),
            { concurrency: 8 },
          );
          const violations: Violation[] = [];
          for (const [index, outcome] of results.entries()) {
            const { chunk, reviewer } = calls[index];
            if (outcome instanceof Error) {
              failedFiles.push(...chunk.files);
              reasons.add(reviewer ? reviewer.modelReference + ': ' + outcome.message : outcome.message);
            } else {
              for (const violation of outcome.violations) {
                violations.push(reviewer ? { ...violation, reviewers: [reviewer.modelReference] } : violation);
              }
            }
          }
          const unique = mergeViolations(violations);
          for (const [file, result] of hits) {
            for (const finding of result.findings) {
              const { line, anchor, reviewers } = finding as Partial<Violation>;
              unique.push({
                file,
                ruleId: finding.ruleId,
                message: finding.message,
                severity: finding.severity === 'error' ? 'error' : 'warn',
                line,
                anchor,
                reviewers,
              });
            }
          }
          for (const [file, token] of reservations) {
            if (failedFiles.includes(file)) continue;
            const findings = unique
              .filter((item) => item.file === file)
              .map((item) => ({
                ...item,
                phase: 'after' as const,
                severity: item.severity === 'error' ? ('error' as const) : ('warn' as const),
              }));
            const committed = yield* reviewIO(() => freshness!.commit(token, { status: 'reviewed', findings }));
            reservations.delete(file);
            hits.set(file, committed);
          }
          for (const item of unique) {
            const budget = hits.get(item.file)?.freshness?.budgets.find((entry) => entry.ruleId === item.ruleId);
            if (budget) {
              item.attemptsRemaining = budget.attemptsRemaining;
              item.escalationDue = budget.escalationDue;
            }
          }
          const degradedReason = [...reasons].join('; ');
          return {
            violations: unique,
            summary: failedFiles.length ? `Evaluation incomplete: ${degradedReason}` : this.#buildSummary(unique),
            filesReviewed: reviewFiles,
            boundaryId: boundaryContext.boundaryId,
            boundary: boundaryContext.boundaryName,
            appliedRules: structuredClone(appliedRules),
            llmSelectedModel: options.plan ? undefined : options.modelReference,
            ...(failedFiles.length ? { degraded: true, degradedReason, failedFiles } : {}),
          };
        }).pipe(Effect.scoped),
        options.invocation,
        signal,
      );
    } catch (error) {
      options.signal?.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      return {
        violations: [],
        summary: `Evaluation failed: ${reason}`,
        filesReviewed: reviewFiles,
        appliedRules: structuredClone(appliedRules),
        degraded: true,
        failedFiles: [...reviewFiles],
        degradedReason: reason,
      };
    }
  }

  #reviewChunk(
    chunk: EvaluationChunk,
    boundary: BoundaryContext,
    enrichments: Map<string, ContextEnrichment>,
    options: EvaluationOptions,
  ) {
    return Effect.gen({ self: this }, function* () {
      if (chunk.prompt.length > MAX_PROMPT_CHARACTERS) {
        return yield* new ReviewFailure({
          message: `Evaluation prompt for ${chunk.files[0]} exceeds ${MAX_PROMPT_CHARACTERS} characters`,
        });
      }
      const key = yield* reviewIO(() =>
        EvalCache.computeKey(
          chunk.fileContents,
          this.#collectRuleFingerprints(chunk.rulesPerFile),
          JSON.stringify({
            files: chunk.files,
            boundary,
            model: options.modelReference,
            policy: options.policyIdentity,
            // Strict entries are independent of which siblings were selected.
            strict: !!options.plan,
            config: options.plan ? undefined : options.configFingerprint,
            timeoutMs: options.timeoutMs,
            enrichments: [...enrichments],
          }),
        ),
      );
      const review = async (signal: AbortSignal) => {
        const content = await options.completion!({
          systemPrompt: this.#buildSystemPrompt(),
          input: chunk.prompt,
          signal,
        });
        signal.throwIfAborted();
        if (content.length > MAX_PROMPT_CHARACTERS) throw new Error('Review response exceeds the supported size.');
        const violations = this.parseResponse(
          content,
          chunk.files,
          chunk.rulesPerFile,
          boundary.configRoot!,
          chunk.fileContents,
          options.path,
        );
        return { violations, filesReviewed: chunk.files, summary: this.#buildSummary(violations) };
      };
      const cache = this.cache;
      if (cache instanceof EvalCache) return yield* cache.lookupEffect(key, review);
      // Preserve compatibility for callers supplying the original synchronous cache port.
      const cached = this.cache.get(key);
      if (cached) return cached;
      const result = yield* reviewIO(review);
      this.cache.set(key, result);
      return result;
    });
  }

  #collectRuleEnrichments(rulesPerFile: Map<string, Map<string, ResolvedRule>>, files: string[], configRoot: string) {
    return Effect.gen(function* () {
      const result = new Map<string, ContextEnrichment>();
      // Deduplicate by function reference : multiple rules can share the same enrichContext
      const seen = new Map<NonNullable<ResolvedRule['definition']['enrichContext']>, ContextEnrichment | null>();

      for (const rules of rulesPerFile.values()) {
        for (const [ruleId, rule] of rules) {
          const fn = rule.definition.enrichContext;
          if (!fn) continue;

          let enrichment: ContextEnrichment | null;
          if (seen.has(fn)) {
            enrichment = seen.get(fn) ?? null;
          } else {
            enrichment = yield* reviewIO(() => fn(files, configRoot));
            seen.set(fn, enrichment);
          }
          if (enrichment) {
            result.set(ruleId, enrichment);
          }
        }
      }
      return result;
    });
  }

  #collectRuleFingerprints(rulesPerFile: Map<string, Map<string, ResolvedRule>>): string[] {
    const fingerprints = new Set<string>();
    for (const [file, rules] of rulesPerFile) {
      for (const [ruleId, rule] of rules) {
        fingerprints.add(
          JSON.stringify({
            file,
            ruleId,
            severity: rule.severity,
            pluginName: rule.pluginName,
            rule: rule.definition.rule,
            rationale: rule.definition.rationale,
            passExamples: rule.definition.passExamples ?? [],
            failExamples: rule.definition.failExamples ?? [],
            ...(rule.options && Object.keys(rule.options).length > 0
              ? { options: ruleOptionsFingerprint(rule.options) }
              : {}),
          }),
        );
      }
    }
    return [...fingerprints].sort();
  }

  private buildAppliedRules(rulesPerFile: Map<string, Map<string, ResolvedRule>>): AppliedRule[] {
    const ruleFileMap = new Map<string, AppliedRule>();

    for (const [filePath, rules] of rulesPerFile) {
      for (const [ruleId, rule] of rules) {
        const identity = resolvedRuleIdentity(ruleId, rule);
        const existing = ruleFileMap.get(identity);
        if (existing) {
          existing.appliesTo.push(filePath);
          continue;
        }

        ruleFileMap.set(identity, {
          ruleId,
          severity: rule.severity,
          pluginName: rule.pluginName,
          rule: rule.definition.rule,
          rationale: rule.definition.rationale,
          ...(rule.options && Object.keys(rule.options).length > 0 ? { options: rule.options } : {}),
          appliesTo: [filePath],
        });
      }
    }

    return [...ruleFileMap.values()].sort(
      (left, right) =>
        left.ruleId.localeCompare(right.ruleId) ||
        left.severity.localeCompare(right.severity) ||
        ruleOptionsFingerprint(left.options).localeCompare(ruleOptionsFingerprint(right.options)),
    );
  }

  #buildSystemPrompt(): string {
    return `You are a code reviewer. Review code against the provided rules and return violations as JSON.

Respond with one final JSON object matching this schema. Revise your answer before replying rather than appending a correction:
{
  "violations": [
    {
      "ruleId": "string : the rule identifier",
      "severity": "error | warn",
      "file": "string : file path",
      "message": "string : description of the violation",
      "anchor": "string | null : the LINE#HASH tag of the offending line, copied exactly from the file listing"
    }
  ]
}

If no violations are found, return {"violations": []}.
Use only the exact rule identifiers and file paths provided in the prompt.
Never report a compliant file as a violation.
Files are listed as LINE#HASH|code. Never invent an anchor; use null when no single line is at fault.
Be precise and only report actual violations.`;
  }

  buildUserPrompt(
    files: string[],
    fileContents: string[],
    rulesPerFile: Map<string, Map<string, ResolvedRule>>,
    boundaryContext?: BoundaryContext,
    ruleEnrichments?: Map<string, ContextEnrichment>,
    path?: EvaluationOptions['path'],
  ): string {
    const header = this.promptHeader(rulesPerFile, boundaryContext, ruleEnrichments);
    return header + files.map((file, i) => this.formatFile(file, fileContents[i], path)).join('');
  }

  private formatFile(file: string, content: string, path?: EvaluationOptions['path']): string {
    const ext = path ? path.extname(file).slice(1) : (/[^/]\.([^./]+)$/.exec(file)?.[1] ?? '');
    return `\n--- ${file} ---\n\`\`\`${ext}\n${formatTaggedLines(splitLines(content))}\n\`\`\`\n`;
  }

  private promptHeader(
    rulesPerFile: Map<string, Map<string, ResolvedRule>>,
    boundaryContext?: BoundaryContext,
    ruleEnrichments?: Map<string, ContextEnrichment>,
  ): string {
    let prompt = '';

    // Include boundary context when available
    if (boundaryContext?.boundaryName) {
      prompt += `SERVICE BOUNDARY: ${boundaryContext.boundaryName} [${boundaryContext.boundaryId}]\n`;
      prompt +=
        'Review these files as part of this service boundary. Apply rules in the context of this service ownership.\n\n';
    }

    prompt += 'Review the following files against their assigned rules:\n\n';

    // Group rules by severity across all files
    const errorRules: { ruleId: string; rule: ResolvedRule; files: string[] }[] = [];
    const warnRules: { ruleId: string; rule: ResolvedRule; files: string[] }[] = [];

    const ruleFileMap = new Map<string, { ruleId: string; rule: ResolvedRule; files: string[] }>();
    for (const [filePath, rules] of rulesPerFile) {
      for (const [ruleId, rule] of rules) {
        const identity = resolvedRuleIdentity(ruleId, rule);
        if (!ruleFileMap.has(identity)) {
          ruleFileMap.set(identity, { ruleId, rule, files: [] });
        }
        ruleFileMap.get(identity)!.files.push(filePath);
      }
    }

    for (const { ruleId, rule, files: ruleFiles } of ruleFileMap.values()) {
      const entry = { ruleId, rule, files: ruleFiles };
      if (rule.severity === 'error') {
        errorRules.push(entry);
      } else {
        warnRules.push(entry);
      }
    }

    // Error rules first
    if (errorRules.length > 0) {
      prompt += 'ERROR RULES (must fix):\n';
      for (const { ruleId, rule, files: ruleFiles } of errorRules) {
        prompt += this.formatRuleWithEnrichment(ruleId, rule, ruleFiles, ruleEnrichments);
      }
      prompt += '\n';
    }

    if (warnRules.length > 0) {
      prompt += 'WARNING RULES (should fix):\n';
      for (const { ruleId, rule, files: ruleFiles } of warnRules) {
        prompt += this.formatRuleWithEnrichment(ruleId, rule, ruleFiles, ruleEnrichments);
      }
      prompt += '\n';
    }

    return prompt + 'FILES:\n';
  }

  private formatRuleWithEnrichment(
    ruleId: string,
    rule: ResolvedRule,
    files: string[],
    ruleEnrichments?: Map<string, ContextEnrichment>,
  ): string {
    let entry = `- [${ruleId}] ${rule.definition.rule}\n`;
    entry += `  Applies to: ${files.join(', ')}\n`;
    entry += `  Rationale: ${rule.definition.rationale}\n`;
    if (rule.options && Object.keys(rule.options).length > 0) {
      entry += `  Options: ${ruleOptionsFingerprint(rule.options)}\n`;
    }
    if (rule.definition.failExamples?.length) {
      entry += `  Bad: ${rule.definition.failExamples[0]}\n`;
    }
    if (rule.definition.passExamples?.length) {
      entry += `  Good: ${rule.definition.passExamples[0]}\n`;
    }

    // Inline enrichment context for this rule
    const enrichment = ruleEnrichments?.get(ruleId);
    if (enrichment) {
      if (enrichment.text) {
        entry += `  Context: ${enrichment.text}\n`;
      }
      if (enrichment.screenshotPaths?.length) {
        entry += `  Screenshot paths (not available to this text-only reviewer):\n`;
        for (const p of enrichment.screenshotPaths) {
          entry += `    - ${p}\n`;
        }
      }
    }

    return entry;
  }

  /** Invalid output must never acknowledge a file as reviewed. */
  parseResponse(
    content: string,
    files: string[],
    rulesPerFile: Map<string, Map<string, ResolvedRule>>,
    configRoot: string,
    fileContents: string[] = [],
    path?: EvaluationOptions['path'],
  ): Violation[] {
    const linesByFile = new Map(files.map((file, index) => [file, fileContents[index]]));
    // A reviewer may explicitly retract a complete answer. Don't guess between unlabeled or repeated answers.
    const [draft, correction, ...extra] = content.split(/\r?\n[ \t]*Correction:[^{}\r\n]*\r?\n/iu);
    if (extra.length > 0) throw new Error('Review response contains more than one correction.');
    const findings = parseReviewObject(draft, correction === undefined);
    const finalFindings = correction === undefined ? findings : parseReviewObject(correction);
    const aliases = this.buildFileAliases(files, configRoot, path);
    const violations: Violation[] = [];
    for (const value of finalFindings) {
      if (!value || typeof value !== 'object') throw new Error('Invalid review violation.');
      const candidate = value as Record<string, unknown>;
      if (
        typeof candidate.ruleId !== 'string' ||
        typeof candidate.file !== 'string' ||
        typeof candidate.message !== 'string' ||
        !candidate.message.trim() ||
        !['error', 'warn'].includes(String(candidate.severity)) ||
        (candidate.line !== undefined &&
          candidate.line !== null &&
          (!Number.isSafeInteger(candidate.line) || Number(candidate.line) < 1))
      ) {
        throw new Error('Invalid review violation fields.');
      }
      const file = aliases.get(this.normalizeFileAlias(candidate.file, path));
      const rule = file ? rulesPerFile.get(file)?.get(candidate.ruleId) : undefined;
      if (!file || !rule) throw new Error('Review response names an unassigned file or rule.');
      if (
        /\b(no violations?(?: found)?|does not violate|is compliant|correctly (?:uses|wraps|implements|follows))\b/i.test(
          candidate.message,
        )
      )
        continue;
      const location = this.locate(candidate.anchor, linesByFile.get(file));
      violations.push({
        file,
        ruleId: candidate.ruleId,
        severity: rule.severity,
        message: candidate.message,
        ...(location ?? (typeof candidate.line === 'number' ? { line: candidate.line } : {})),
      });
    }
    return mergeViolations(violations);
  }

  /** Trust an anchor only where its hash still names one line of the reviewed content. */
  private locate(anchor: unknown, content: string | undefined): { line: number; anchor: string } | undefined {
    if (typeof anchor !== 'string' || content === undefined) return undefined;
    let parsed: { line: number; hash: string };
    try {
      parsed = parseLineAnchor(anchor.trim());
    } catch {
      return undefined;
    }
    const hashes = splitLines(content).map(hashLine);
    const matches = hashes.flatMap((hash, index) => (hash === parsed.hash ? [index + 1] : []));
    const line = matches.includes(parsed.line) ? parsed.line : matches.length === 1 ? matches[0] : undefined;
    return line === undefined ? undefined : { line, anchor: `${line}#${parsed.hash}` };
  }
  private buildFileAliases(files: string[], configRoot: string, path?: EvaluationOptions['path']): Map<string, string> {
    const aliases = new Map<string, string>();
    const ambiguous = new Set<string>();

    for (const file of files) {
      const absoluteFile = path?.resolve(file) ?? file;
      const candidates = [
        file,
        absoluteFile,

        path ? path.relative(configRoot, absoluteFile) : absoluteFile.slice(configRoot.length).replace(/^\//, ''),
      ];
      for (const candidate of candidates) {
        const alias = this.normalizeFileAlias(candidate, path);
        const existing = aliases.get(alias);
        if (existing && existing !== file) ambiguous.add(alias);
        else aliases.set(alias, file);
      }
    }

    for (const alias of ambiguous) aliases.delete(alias);
    return aliases;
  }

  private normalizeFileAlias(file: string, path?: EvaluationOptions['path']): string {
    return (path?.normalize(file) ?? file).replaceAll('\\', '/').replace(/^\.\//, '');
  }

  #buildEvaluationChunks(
    files: string[],
    fileContents: string[],
    rulesPerFile: Map<string, Map<string, ResolvedRule>>,
    boundaryContext?: BoundaryContext,
    ruleEnrichments?: Map<string, ContextEnrichment>,
    path?: EvaluationOptions['path'],
  ): EvaluationChunk[] {
    // The common case fits in one call. Avoid rebuilding a progressively larger rule header for every file.
    const sections = files.map((file, index) => this.formatFile(file, fileContents[index], path));
    if (files.length && sections.reduce((size, text) => size + text.length, 0) <= MAX_PROMPT_CHARACTERS) {
      const assigned = new Map(files.map((file) => [file, rulesPerFile.get(file)!]));
      const prompt = this.promptHeader(assigned, boundaryContext, ruleEnrichments) + sections.join('');
      if (prompt.length <= MAX_PROMPT_CHARACTERS) return [{ files, fileContents, rulesPerFile: assigned, prompt }];
    }
    const chunks: EvaluationChunk[] = [];
    let start = 0;
    let header = '';
    let body = '';
    let assigned = new Map<string, Map<string, ResolvedRule>>();
    const flush = (end: number) => {
      chunks.push({
        files: files.slice(start, end),
        fileContents: fileContents.slice(start, end),
        rulesPerFile: assigned,
        prompt: header + body,
      });
      start = end;
      body = '';
      assigned = new Map();
    };
    for (const [index, file] of files.entries()) {
      const section = sections[index];
      const rules = rulesPerFile.get(file)!;
      assigned.set(file, rules);
      let candidate = this.promptHeader(assigned, boundaryContext, ruleEnrichments);
      if (index > start && candidate.length + body.length + section.length > MAX_PROMPT_CHARACTERS) {
        assigned.delete(file);
        flush(index);
        assigned.set(file, rules);
        candidate = this.promptHeader(assigned, boundaryContext, ruleEnrichments);
      }
      header = candidate;
      body += section;
    }
    if (start < files.length) flush(files.length);
    return chunks;
  }

  #buildSummary(violations: Violation[]): string {
    if (violations.length === 0) return 'No violations found.';
    const errors = violations.filter((v) => v.severity === 'error').length;
    const warnings = violations.filter((v) => v.severity === 'warn').length;
    const parts: string[] = [];
    if (errors > 0) parts.push(`${errors} error(s)`);
    if (warnings > 0) parts.push(`${warnings} warning(s)`);
    return `Found ${parts.join(' and ')}.`;
  }

  private filterPreflightRules(
    rulesPerFile: Map<string, Map<string, ResolvedRule>>,
  ): Map<string, Map<string, ResolvedRule>> {
    const filtered = new Map<string, Map<string, ResolvedRule>>();
    for (const [file, rules] of rulesPerFile) {
      const fileRules = new Map<string, ResolvedRule>();
      for (const [ruleId, rule] of rules) {
        if (!rule.definition.preflight) {
          fileRules.set(ruleId, rule);
        }
      }
      if (fileRules.size > 0) {
        filtered.set(file, fileRules);
      }
    }
    return filtered;
  }
}
