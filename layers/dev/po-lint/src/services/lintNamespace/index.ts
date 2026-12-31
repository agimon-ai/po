import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Schema, SchemaIssue } from 'effect';

import { checkInputSchema, patternsInputSchema } from '../../schemas/namespace';
import type { SessionReviewRuntime } from '../sessionReview/type';

type Note = ((message: string) => void) | undefined;

const invalidArgs = (message: string): Error =>
  Object.assign(new TypeError(message), { code: 'member/invalid_args', ran: false });

/**
 * Normalizes agent input before strict validation. Trivial slips (extra keys, a single file string, `file`
 * instead of `files`) proceed with a note; anything else fails as member/invalid_args, never internal_error.
 */
function normalizeInput(member: 'check' | 'patterns', input: unknown, note: Note): Record<string, unknown> {
  if (typeof input === 'string') input = { files: [input] };
  else if (Array.isArray(input)) input = { files: input };
  if (input === null || typeof input !== 'object') throw invalidArgs(`lint.${member} expects { files: string[] }.`);
  const { files, file, ...rest } = input as Record<string, unknown>;
  const allowed = member === 'check' ? new Set(['mode']) : new Set<string>();
  const normalized: Record<string, unknown> = {};
  let list = files ?? file;
  if (files === undefined && file !== undefined) note?.(`lint.${member} read 'file' as 'files'.`);
  else if (file !== undefined) rest.file = file;
  if (typeof list === 'string') {
    if (files !== undefined) note?.(`lint.${member} wrapped the single 'files' string in an array.`);
    list = [list];
  }
  normalized.files = list;
  const ignored = Object.keys(rest).filter((key) => !allowed.has(key));
  if (ignored.length) note?.(`lint.${member} ignored unknown keys: ${ignored.join(', ')}.`);
  for (const key of allowed) if (rest[key] !== undefined) normalized[key] = rest[key];
  return normalized;
}

function parseInput<T>(member: 'check' | 'patterns', schema: Schema.Decoder<T>, input: unknown, note: Note): T {
  const parsed = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(normalizeInput(member, input, note));
  if (parsed._tag === 'Success') return parsed.success;
  const detail = SchemaIssue.makeFormatterStandardSchemaV1()(parsed.failure.issue)
    .issues.map((issue) => `${issue.path?.map(String).join('.') || 'input'}: ${issue.message}`)
    .join('; ');
  throw invalidArgs(
    `lint.${member} invalid input (${detail}). Expected { files: string[] (1-100)${member === 'check' ? ", mode?: 'rules'|'preflight'|'full'" : ''} }.`,
  );
}

const declarations = `
interface LintDiagnostic { file: string; ruleId: string; severity: 'error'|'warn'|'off'; message: string; line?: number; anchor?: string; reviewers?: string[] }
interface LintAppliedRule { ruleId: string; severity: 'error'|'warn'|'off'; pluginName: string; rule: string; rationale: string; options?: Record<string, unknown>; appliesTo: string[] }
interface LintResult { filesReviewed: string[]; skipped?: { file: string; reason: string }[]; violations: LintDiagnostic[]; summary: string; appliedRules?: LintAppliedRule[]; boundary?: string; boundaryId?: string; sessionId?: string; failedFiles?: string[]; degraded?: boolean; degradedReason?: string; llmSelectedProvider?: string; llmSelectedModel?: string; llmAttempts?: { tool: string; status: 'selected'|'skipped'|'failed'; model?: string; reason?: string }[]; llmUsage?: { inputTokens?: number; outputTokens?: number; costUsd?: number } }
interface LintStatus { files: { path: string; boundaryId: string; contentHash: string; reviewedHash?: string; status: 'pending'|'reviewing'|'reviewed'|'failed' }[]; queued: number; inFlight: number; reviewer: 'available'|'unavailable'|'disabled' }
declare const lint: {
 /** Default mode 'full' adds model review and can take minutes. Subagents default to 'preflight' (deterministic rules, milliseconds) so the call fits their exec limit; pass mode: 'full' to opt in. */
 check(input: {files: string[]; mode?: 'rules'|'preflight'|'full'}): Promise<LintResult>;
 patterns(input: {files: string[]}): Promise<Record<string,{name: string; plugin: string; description: string; includes: string[]}[]>>;
 reviewPending(): Promise<LintResult[]>;
 status(): LintStatus;
 /** Re-reads vibe-lint config and rule plugins from disk now, then re-tracks reviewed files. Call after changing rules outside native edit/write. */
 reload(): Promise<LintStatus>;
};`;

export function createLintNamespace(
  sessionId: string,
  runtime: SessionReviewRuntime,
  lifetime: AbortSignal,
): PoCodemodeNamespace {
  return {
    name: 'lint',
    safeParseArgs(member, args) {
      if (member !== 'check' && member !== 'patterns') return { success: true, args };
      const raw = args[0];
      if (args.length !== 1 || raw === null || (typeof raw !== 'string' && typeof raw !== 'object'))
        return { success: false, hint: 'Pass one object with files: [path].' };
      if (typeof raw === 'object' && 'file' in raw && 'files' in raw)
        return { success: false, hint: 'Pass only files: [path], not both file and files.' };
      const warnings: string[] = [];
      if (typeof raw === 'string' || Array.isArray(raw))
        warnings.push('wrapped the file input. Use { files: [path] }.');
      const input = normalizeInput(member, raw, (message) =>
        warnings.push(message.includes('ignored') ? 'ignored extra fields. Use only documented options.' : message),
      );
      const parsed = Schema.decodeUnknownResult(member === 'check' ? checkInputSchema : patternsInputSchema, {
        onExcessProperty: 'error',
      })(input);
      if (parsed._tag === 'Failure')
        return {
          success: false,
          hint:
            SchemaIssue.makeFormatterStandardSchemaV1()(parsed.failure.issue).issues[0]?.path?.[0] === 'mode'
              ? 'Use mode rules, preflight or full.'
              : 'Supply files as 1 to 100 nonempty paths, up to 4096 characters each.',
        };
      return { success: true, args: [parsed.success], warnings };
    },
    summary:
      'Architectural review: check explicit files, show patterns, review queued changes, inspect coverage, and hot reload rules.',
    declarations,
    sync: ['status'],
    // check and patterns are JSON-in, JSON-out async reads, so bounded subagents may call them. They resolve
    // relative paths against run.child.cwd. status stays synchronous and main-only, so children never bind it.
    portable: true,
    access: {
      caller: 'main',
      childScope: 'honors-run-child',
      effect: 'read',
      members: {
        check: { caller: 'any', effect: 'read' },
        patterns: { caller: 'any', effect: 'read' },
        reviewPending: { effect: 'session' },
        reload: { caller: 'main', effect: 'write' },
      },
    },
    bind(run) {
      if (run.sessionId !== sessionId) throw new Error('lint belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const signal = AbortSignal.any([run.signal, lifetime]);
      const assert = () => {
        signal.throwIfAborted();
        if (disposed) throw new Error('lint execution is disposed.');
      };
      const call = async <T>(operation: () => Promise<T>) => {
        assert();
        const value = await operation();
        assert();
        return structuredClone(value);
      };
      const members: Record<string, unknown> = Object.create(null);
      // A subagent names files relative to its own working directory; the review runtime resolves against the session.
      const childCwd = run.child?.cwd;
      const fromChild = <T extends { files: string[] }>(input: T): T =>
        childCwd
          ? { ...input, files: input.files.map((file) => (file.startsWith('/') ? file : `${childCwd}/${file}`)) }
          : input;
      // Full review waits on model reviewers for longer than a subagent's exec limit, so a child that omits
      // mode gets the deterministic preflight pass and a note on how to opt in.
      const forChild = <T extends { mode?: 'rules' | 'preflight' | 'full' }>(input: T): T => {
        if (run.caller !== 'child' || input.mode !== undefined) return input;
        run.note?.("lint.check ran mode 'preflight' for this subagent; pass mode: 'full' for model review (slow).");
        return { ...input, mode: 'preflight' };
      };
      const note: Note = run.note?.bind(run);
      members.check = (input: unknown) =>
        call(() => runtime.check(forChild(fromChild(parseInput('check', checkInputSchema, input, note))), signal));
      members.patterns = (input: unknown) =>
        call(() => runtime.patterns(fromChild(parseInput('patterns', patternsInputSchema, input, note)), signal));
      members.reviewPending = () => call(() => runtime.reviewPending(signal));
      members.reload = () => call(() => runtime.reload(signal));
      members.status = () => {
        assert();
        return structuredClone(runtime.status());
      };
      return members;
    },
  };
}
