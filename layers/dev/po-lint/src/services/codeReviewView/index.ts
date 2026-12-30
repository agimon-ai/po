import { formatMessage } from '@agimon-ai/po-core/locale';
import type { ReviewerSnapshot, ReviewerState, ReviewFindingView } from '@agimon-ai/po-core/review';
import { hashLine, parseLineAnchor } from '@agimon-ai/po-hashline';

import { MAX_PUBLISHED_FINDINGS } from '../../constants/codeReview';
import type { EvalResult } from '../../types/vibeLint';
import type {
  CodeReviewBoundaryView,
  CodeReviewFindingView,
  CodeReviewRequestKind,
  CodeReviewView,
} from '../../types/webCodeReview';
import { violationKey } from '../evalEngine';
import type { ReviewFile } from '../reviewState/type';
import type { CodeReviewViewInput, FindingEntry, RequestMessage } from './type';

const MAX_CODE_CHARACTERS = 240;
/** Lines each side of the anchored one the sheet shows when a finding is expanded. */
const CONTEXT_LINES = 5;

const clip = (text: string) => (text.length > MAX_CODE_CHARACTERS ? `${text.slice(0, MAX_CODE_CHARACTERS)}…` : text);

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);

const shortHash = (text: string): string => {
  const lanes = new Uint32Array(2).fill(0x811c9dc5);
  for (let i = 0; i < text.length; i++) {
    const lane = i & 1;
    lanes[lane] = Math.imul(lanes[lane] ^ text.charCodeAt(i), 0x01000193);
  }
  return Array.from(lanes, (n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
};

/** Stable per-finding key across rounds: uses the verified line-content anchor hash when present so moved lines keep one identity. */
export function codeFindingFingerprint(input: {
  path: string;
  ruleId: string;
  anchor?: string;
  message: string;
}): string {
  if (input.anchor) {
    try {
      const { hash } = parseLineAnchor(input.anchor);
      return `${input.path}:${input.ruleId}#${hash}`;
    } catch {
      // Malformed restored anchor falls back to the normalized message key.
    }
  }
  const normalized = input.message.trim().replace(/\s+/g, ' ');
  return `${input.path}:${input.ruleId}@${shortHash(normalized)}`;
}
/** Every violation of the current results, keyed per violation so the cockpit can name one. */
export async function listFindings(
  findings: CodeReviewViewInput['findings'],
  digest: CodeReviewViewInput['digest'],
): Promise<FindingEntry[]> {
  const seen = new Set<string>();
  const entries: FindingEntry[] = [];
  for (const finding of findings) {
    for (const violation of finding.result.violations) {
      if (violation.severity === 'off') continue;
      const key = (await digest(finding.key + '\0' + violationKey(violation))).slice(0, 32);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        key,
        resultKey: finding.key,
        violation,
        delivered: finding.delivered,
        ...(finding.result.boundary ? { boundary: finding.result.boundary } : {}),
      });
    }
  }
  return entries;
}

/** Files outside every configured boundary share one row instead of one row each. */
const UNASSIGNED = 'Unassigned';

const groupBoundaries = (files: ReviewFile[]): CodeReviewBoundaryView[] => {
  const groups = new Map<string, CodeReviewBoundaryView>();
  for (const file of files) {
    const boundary = file.boundaryName ?? UNASSIGNED;
    const group = groups.get(boundary) ?? { boundary, files: 0 };
    group.files += 1;
    if (file.startedAt !== undefined) group.startedAt = Math.min(group.startedAt ?? file.startedAt, file.startedAt);
    groups.set(boundary, group);
  }
  return [...groups.values()];
};

/** Where the anchored line is now: its text and surroundings when the hash still names it, otherwise changed. */
async function locate(
  violation: FindingEntry['violation'],
  readLines: CodeReviewViewInput['readLines'],
  cache: Map<string, Promise<string[] | undefined>>,
): Promise<Pick<CodeReviewFindingView, 'code' | 'context' | 'changed'>> {
  if (!violation.anchor || violation.line === undefined) return {};
  const lines = cache.get(violation.file) ?? readLines(violation.file);
  cache.set(violation.file, lines);
  const all = await lines;
  const text = all?.[violation.line - 1];
  let hash: string;
  try {
    ({ hash } = parseLineAnchor(violation.anchor));
  } catch {
    // A restored journal entry with a malformed anchor cannot be pinned; say so instead of guessing.
    return { changed: true };
  }
  if (all === undefined || text === undefined || hashLine(text) !== hash) return { changed: true };
  const start = Math.max(1, violation.line - CONTEXT_LINES);
  // ponytail: up to 11 clipped lines per finding, at most MAX_PUBLISHED_FINDINGS of them per frame. Fetch on expand if frames grow too big.
  const context = all
    .slice(start - 1, violation.line + CONTEXT_LINES)
    .map((line, index) => ({ line: start + index, text: clip(line) }));
  return { code: clip(text), context };
}

/** The session's review as the cockpit shows it. */
export async function buildCodeReviewView(input: CodeReviewViewInput): Promise<CodeReviewView> {
  const cache = new Map<string, Promise<string[] | undefined>>();
  // Errors first, queued before sent so a held error survives the cap, then the newest held warnings.
  const rank = (entry: FindingEntry) => (entry.violation.severity === 'warn' ? 2 : entry.delivered ? 1 : 0);
  const entries = (await listFindings(input.findings, input.digest))
    .sort((left, right) => rank(left) - rank(right))
    .slice(0, MAX_PUBLISHED_FINDINGS);
  const findings = await Promise.all(
    entries.map(async (entry): Promise<CodeReviewFindingView> => {
      const { violation } = entry;
      const severity = violation.severity === 'warn' ? 'warn' : 'error';
      const relativePath = input.relative(violation.file);
      const fingerprint = codeFindingFingerprint({
        path: relativePath,
        ruleId: violation.ruleId,
        ...(violation.anchor === undefined ? {} : { anchor: violation.anchor }),
        message: violation.message,
      });
      return {
        key: entry.key,
        fingerprint,
        path: relativePath,
        ...(violation.line === undefined ? {} : { line: violation.line }),
        ...(violation.anchor === undefined ? {} : { anchor: violation.anchor }),
        ruleId: violation.ruleId,
        severity,
        message: violation.message,
        ...(violation.reviewers ? { reviewers: [...violation.reviewers] } : {}),
        delivery:
          severity === 'error'
            ? entry.delivered
              ? 'sent'
              : 'queued'
            : input.requested.has(entry.key)
              ? 'requested'
              : 'held',
        ...(await locate(violation, (file) => input.readLines(file), cache)),
      };
    }),
  );
  const files = input.status.files;
  return {
    reviewer: input.reviewerDisabled ? 'disabled' : input.reviewerAvailable ? 'available' : 'unavailable',
    reviewing: groupBoundaries(files.filter((file) => file.status === 'reviewing')),
    waiting: input.reviewerDisabled ? [] : groupBoundaries(files.filter((file) => file.status === 'pending')),
    reviewed: files.filter((file) => file.status === 'reviewed').length,
    failed: files.filter((file) => file.status === 'failed').length,
    ...(input.status.lastReviewAt === undefined ? {} : { lastReviewAt: input.status.lastReviewAt }),
    findings,
    ...(input.followUpsPaused && findings.some((finding) => finding.delivery === 'queued')
      ? { followUpsPaused: true as const }
      : {}),
  };
}

/** Map the session code review view into a po-review {@link ReviewerSnapshot}. */
export function buildReviewerSnapshot(view: CodeReviewView, updatedAt = Date.now()): ReviewerSnapshot {
  const seen = new Set<string>();
  const findings: ReviewFindingView[] = [];
  for (const finding of view.findings) {
    const fingerprint = finding.fingerprint ?? codeFindingFingerprint(finding);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const blocking = finding.severity === 'error';
    findings.push({
      fingerprint,
      severity: blocking ? 'blocking' : 'advisory',
      delivery: blocking ? 'auto' : 'held',
      title: finding.message,
      ruleRef: { id: finding.ruleId },
      evidence: {
        kind: 'code',
        path: finding.path,
        ...(finding.line === undefined ? {} : { line: finding.line }),
        ...(finding.code === undefined ? {} : { excerpt: finding.code }),
      },
    });
  }
  const autoCount = findings.filter((item) => item.delivery === 'auto').length;
  const heldCount = findings.filter((item) => item.delivery === 'held').length;
  const state: ReviewerState =
    view.reviewer === 'disabled' ? 'off' : view.reviewing.length > 0 ? 'checking' : autoCount > 0 ? 'fixing' : 'clean';
  const summary =
    state === 'off'
      ? 'Code review is off'
      : state === 'checking'
        ? 'Checking changes'
        : state === 'fixing'
          ? `${autoCount} ${autoCount === 1 ? 'problem' : 'problems'} to fix`
          : heldCount > 0
            ? `${heldCount} optional ${heldCount === 1 ? 'suggestion' : 'suggestions'}`
            : 'No problems found';
  return {
    reviewerId: 'code',
    state,
    summary,
    findings,
    updatedAt,
  };
}
const describe = (entry: FindingEntry, relative: CodeReviewViewInput['relative']) => {
  const { violation } = entry;
  const where = `${relative(violation.file)}${violation.line ? `:${violation.line}` : ''}`;
  return (
    `${where} [${violation.ruleId}] ${violation.message}` +
    (violation.reviewers?.length ? ' (' + violation.reviewers.join(', ') + ')' : '')
  );
};

/** What Po reads and what the transcript shows when the person asks about findings. */
export function requestMessage(
  kind: CodeReviewRequestKind,
  entries: FindingEntry[],
  relative: CodeReviewViewInput['relative'],
  comment?: string,
  t = english,
): RequestMessage {
  const lines = entries.map((entry) => describe(entry, relative)).join('\n');
  const rules = [...new Set(entries.map((entry) => entry.violation.ruleId))];
  const note = comment?.trim() ? `\n\nThe person's note:\n${comment.trim()}` : '';
  if (kind === 'fix') {
    return {
      text: `The person asked you to fix these lint findings:\n${lines}${note}`,
      notice:
        entries.length === 1
          ? t('lint.notice.fixFinding', 'You asked Po to fix {count} finding', { count: entries.length })
          : t('lint.notice.fixFindings', 'You asked Po to fix {count} findings', { count: entries.length }),
    };
  }
  return {
    text:
      'The person asked you to adjust the vibe-lint rules behind these findings rather than the code. ' +
      'Change the rule configuration (po-lint.config.yaml) so the rule matches how they want to work, ' +
      `and explain the change:\n${lines}${note}`,
    notice:
      rules.length === 1
        ? t('lint.notice.updateRule', 'You asked Po to update {count} rule ({rules})', {
            count: rules.length,
            rules: rules.join(', '),
          })
        : t('lint.notice.updateRules', 'You asked Po to update {count} rules ({rules})', {
            count: rules.length,
            rules: rules.join(', '),
          }),
  };
}

/** The one-line notice for an automatic follow-up, so the transcript reads as Po's event, not the person's turn. */
export function reviewNotice(results: EvalResult[], heldWarnings: number, t = english): string {
  const boundaries = [...new Set(results.flatMap((result) => (result.boundary ? [result.boundary] : [])))];
  const errors = results.reduce(
    (count, result) => count + result.violations.filter((item) => item.severity === 'error').length,
    0,
  );
  const parts = [t('lint.notice.codeReview', 'Code review')];
  if (boundaries.length) parts.push(boundaries.join(', '));
  if (results.some((result) => result.degraded)) parts.push(t('lint.notice.incomplete', 'review incomplete'));
  if (errors)
    parts.push(
      errors === 1
        ? t('lint.notice.errorSent', '{count} error sent to Po', { count: errors })
        : t('lint.notice.errorsSent', '{count} errors sent to Po', { count: errors }),
    );
  if (heldWarnings)
    parts.push(
      heldWarnings === 1
        ? t('lint.notice.warningHeld', '{count} warning for you', { count: heldWarnings })
        : t('lint.notice.warningsHeld', '{count} warnings for you', { count: heldWarnings }),
    );
  return parts.join(' · ');
}
