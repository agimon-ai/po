import type { ToolResultView } from '@agimon-ai/po-core/web';
import type { MessageLine, MessageLineTone } from '@agimon-ai/po-web-components';

/**
 * Purpose-first summaries for the goal tools. The TUI leaves these on Pi's
 * default shell; the shapes come from src/services/tools.ts (the inputs) and
 * the goal manager's messageResult, which reports a one-line outcome with
 * `details.error` marking a refusal.
 *
 * `goal` is the code-mode namespace call (`goal.complete`, `goal.block`,
 * `goal.resume`) the session records with `args.action` and a result whose
 * `details` carry `ok`, the reviewer `score`, and `failedCriteria`.
 */

export const GOAL_TOOL_NAMES = ['goal', 'goal_complete', 'goal_blocked'] as const;

/** The toned lines the shared MessageLines draws; the vocabulary is the components package's. */
export type LineTone = MessageLineTone;
export type ToolLine = MessageLine;

export interface GoalCallSummary {
  action: string;
  detail?: string;
  metadata: string[];
}

export interface GoalRenderOptions {
  expanded: boolean;
  isError: boolean;
  isPartial: boolean;
}

type JsonRecord = Record<string, unknown>;

const PREVIEW_LENGTH = 72;

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function inlineText(value: string): string {
  let normalized = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    normalized += code <= 31 || code === 127 ? ' ' : character;
  }
  return normalized.replace(/\s+/gu, ' ').trim();
}

function readString(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? inlineText(value) || undefined : undefined;
}

function preview(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.length > PREVIEW_LENGTH ? `${value.slice(0, PREVIEW_LENGTH - 3)}…` : value;
}

function line(text: string, tone: LineTone, extra: Omit<ToolLine, 'text' | 'tone'> = {}): ToolLine {
  return { text, tone, ...extra };
}

function outputText(result: ToolResultView | null): string {
  if (!result) return '';
  return inlineText(
    result.content
      .flatMap((item) => {
        const record = asRecord(item);
        return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
      })
      .join(' '),
  );
}

/** The namespace call's action, defaulting to complete for a record that omits it. */
function namespaceAction(args: JsonRecord): 'complete' | 'block' | 'resume' {
  const action = args.action;
  return action === 'block' || action === 'resume' ? action : 'complete';
}

/** What the reviewer said about a namespace call: its score, the unmet criteria, and its verdict. */
export interface GoalReviewSummary {
  rejected: boolean;
  score?: number;
  failedCriteria: string[];
  verdict?: string;
}

/** The review outcome a live `goal` card shows, or undefined for the legacy tools and while running. */
export function goalReviewSummary(
  toolName: string,
  result: ToolResultView | null,
  isError: boolean,
): GoalReviewSummary | undefined {
  if (toolName !== 'goal' || !result) return undefined;
  const details = asRecord(result.details);
  const text = outputText(result);
  let verdict: string | undefined;
  try {
    const parsed = asRecord(JSON.parse(text));
    verdict = parsed ? readString(parsed, 'verdict') : undefined;
  } catch {
    verdict = text || undefined;
  }
  const failed = Array.isArray(details?.failedCriteria)
    ? details.failedCriteria.filter((id): id is string => typeof id === 'string' && /^c\d+$/u.test(id))
    : [];
  const score = details?.score;
  return {
    rejected: isError || details?.ok === false || details?.error === true,
    ...(typeof score === 'number' && Number.isFinite(score) ? { score } : {}),
    failedCriteria: failed,
    ...(verdict ? { verdict } : {}),
  };
}

/** The header beside the tool name: complete with its summary, or blocked with its reason and recurrence. */
export function goalCallSummary(toolName: string, args: JsonRecord): GoalCallSummary {
  if (toolName === 'goal') {
    const count = args.criteria;
    const metadata =
      typeof count === 'number' && Number.isFinite(count) && count > 0
        ? [`${count} ${count === 1 ? 'criterion' : 'criteria'}`]
        : [];
    return { action: namespaceAction(args), metadata };
  }
  if (toolName === 'goal_complete') {
    const summary = preview(readString(args, 'summary'));
    return { action: 'complete', ...(summary ? { detail: summary } : {}), metadata: [] };
  }
  const reason = preview(readString(args, 'reason'));
  const turns = args.repeated_turns;
  const metadata =
    typeof turns === 'number' && Number.isFinite(turns) ? [`${turns} ${turns === 1 ? 'turn' : 'turns'}`] : [];
  return { action: 'blocked', ...(reason ? { detail: reason } : {}), metadata };
}

/** The body: the manager's one-line outcome, with the full summary or evidence once expanded. */
export function goalResultLines(
  toolName: string,
  args: JsonRecord,
  result: ToolResultView | null,
  options: GoalRenderOptions,
): ToolLine[] {
  if (options.isPartial) return [line('◐ recording the goal outcome', 'warning')];
  if (toolName === 'goal') {
    const action = namespaceAction(args);
    const review = goalReviewSummary(toolName, result, options.isError);
    const lines = review?.rejected
      ? [line(`✗ ${action} rejected`, 'error')]
      : [line(`✓ ${action} accepted`, 'success')];
    if (review?.verdict) lines.push(line(options.expanded ? review.verdict : (preview(review.verdict) ?? ''), 'text'));
    return lines;
  }
  const text = outputText(result);
  const refused = options.isError || asRecord(result?.details)?.error === true;
  const lines = refused
    ? [line(`✗ ${text || `${toolName} refused`}`, 'error')]
    : [line(`✓ ${text || (toolName === 'goal_complete' ? 'goal complete' : 'goal blocked')}`, 'success')];
  if (!options.expanded) return lines;
  const fields: ReadonlyArray<[string, string]> =
    toolName === 'goal_complete'
      ? [
          ['goal_id', 'goal'],
          ['summary', 'summary'],
        ]
      : [
          ['goal_id', 'goal'],
          ['reason', 'reason'],
          ['evidence', 'evidence'],
        ];
  for (const [key, label] of fields) {
    const value = readString(args, key);
    if (value) lines.push(line(`${label} ${value}`, 'text'));
  }
  return lines;
}
