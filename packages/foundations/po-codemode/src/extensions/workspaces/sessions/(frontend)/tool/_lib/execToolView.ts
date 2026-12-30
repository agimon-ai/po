// Imports nothing at runtime: the web and native cards share it, and the native
// bundle may not load the web contract.
import type { ToolMessageRenderProps, ToolResultView } from '@agimon-ai/po-core/web';

import type {
  BackgroundScriptOutcome,
  BackgroundScriptView,
  RecentBackgroundScriptView,
} from '../../../../../../types/backgroundScripts';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

/** The fallback when no translator is passed: the English text with its `{name}` slots filled. */
const english: Translate = (_key, fallback, vars) =>
  fallback.replace(/\{(\w+)\}/gu, (slot, name: string) => (vars?.[name] === undefined ? slot : String(vars[name])));

/** Tool names this package registers (registerTool's `name`). */
export const execToolName = 'exec' as const;
export const discoverToolName = 'discover' as const;
export const execCancelToolName = 'exec_cancel' as const;
export const runScriptToolName = 'run_script' as const;

// discover heads a namespace's declarations with these lines; they read better as labelled facts than as code.
const DISCOVER_HINT = /^(Guide|Owner|Related): (.+)$/u;

const SUMMARY_MAX = 120;
const ARGS_MAX = 160;
const CALLS_MAX = 50;
// Enough of a run id to tell two apart when the page no longer knows the script's name.
const SHORT_ID = 9;
const IMAGE_TYPES = /^image\/(?:png|jpeg|webp|gif)$/u;
const SAVED_LINE = /^Saved as (\S+) \((.+)\)$/u;
// exec appends this when it clipped the result; the path opens the whole log.
const LOG_LINE = /^Full (?:console log|result): (.+)$/u;
// A heading or a fence starts a line of Markdown, never one of JSON or a log.
const DOCUMENT_LINE = /^(?:#{1,6} |```)/mu;
// Hashline wire format: optional grep marker, line number, 3-letter tag, pipe.
const HASHLINE_LINE = /^(?:>> | {3})?\d+#[a-z]{3}\|/mu;
// Markdown prose structures beyond headings and fences: lists, blockquotes, tables, bold, links.
const MARKDOWN_STRUCTURE =
  /(?:^(?:[-*+] |\d+\. |> )|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\)|^\|.+\|\s*$\n^\|[\s:|-]+\|\s*$)/mu;
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The script the call ran, exactly as the agent wrote it. */
export function execCode(args: Readonly<Record<string, unknown>>): string {
  return typeof args.code === 'string' ? args.code : '';
}

/** The header line: the script's first line, with a leading `//` comment marker dropped. */
export function execSummary(args: Readonly<Record<string, unknown>>, t?: Translate): string {
  const say = t ?? english;
  const first = execCode(args)
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '');
  if (first !== undefined) return clip(first.replace(/^\/\/+\s*/u, ''), SUMMARY_MAX);
  const name = scriptName(args);
  return name === undefined
    ? say('codemode.ui.scriptLabel', 'Script')
    : say('codemode.ui.runScriptLabel', 'Run {name}', { name: clip(name, SUMMARY_MAX) });
}

/** The file a run_script call names: its specifier, or the file name of an absolute path. */
export function scriptName(args: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof args.path !== 'string' || args.path.trim() === '') return undefined;
  const path = args.path.trim();
  return path.startsWith('/') ? (path.split('/').at(-1) ?? path) : path;
}

/** One namespace call the script made, as exec reports it in the result's details. */
export interface ExecCall {
  /** The member called, such as `browser.click` or `mcp.github.search_issues`. */
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  ms: number;
  /** The tool name whose own card shows this call, when another package has one. */
  tool?: string;
  error?: string;
  result?: ToolResultView;
}

function callOf(value: unknown): ExecCall | undefined {
  const call = record(value);
  if (call === undefined || typeof call.name !== 'string' || call.name === '') return undefined;
  const result = record(call.result);
  return {
    name: call.name,
    args: record(call.args) ?? {},
    ok: call.ok !== false,
    ms: typeof call.ms === 'number' && Number.isFinite(call.ms) && call.ms >= 0 ? Math.round(call.ms) : 0,
    ...(typeof call.tool === 'string' && call.tool !== '' ? { tool: call.tool } : {}),
    ...(typeof call.error === 'string' && call.error !== '' ? { error: call.error } : {}),
    ...(result !== undefined && Array.isArray(result.content)
      ? { result: { content: result.content, details: result.details } }
      : {}),
  };
}

/** The nested calls recorded in a result's details; anything malformed is skipped. */
export function execCalls(details: unknown): ExecCall[] {
  const calls = record(details)?.calls;
  if (!Array.isArray(calls)) return [];
  return calls
    .slice(0, CALLS_MAX)
    .map(callOf)
    .filter((call): call is ExecCall => call !== undefined);
}

/** A call's arguments on one line, for a row that has no card of its own: `key: value · key: value`, strings unquoted. */
export function callArgsSummary(args: Readonly<Record<string, unknown>>): string {
  const pairs = Object.entries(args).map(
    ([key, value]) => `${key}: ${typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))}`,
  );
  return clip(pairs.join(' · '), ARGS_MAX);
}

/** A script's return on one line: a JSON object folds like call arguments, other JSON compacts, plain text joins its lines. */
export function returnSummary(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text.split('\n').join(' ');
  }
  const object = record(value);
  return object !== undefined && Object.keys(object).length > 0
    ? callArgsSummary(object)
    : clip(JSON.stringify(value), ARGS_MAX);
}

export interface ExecImage {
  mimeType: string;
  data: string;
}

export interface ExecResultView {
  lines: string[];
  /** The saved-script footer exec appends: the id to import it by, and where it lives. */
  saved?: { id: string; path: string };
  /** The whole console log exec saved when it clipped the printed one. */
  log?: string;
  images: ExecImage[];
}

/** What a result holds, with the saved-script footer and the pictures taken out of the text. */
export function execResultView(result: ToolResultView | null): ExecResultView {
  if (result === null) return { lines: [], images: [] };
  let saved: ExecResultView['saved'];
  let log: string | undefined;
  const texts: string[] = [];
  const images: ExecImage[] = [];
  for (const block of result.content) {
    const item = record(block);
    if (item?.type === 'text' && typeof item.text === 'string') {
      const match = SAVED_LINE.exec(item.text.trim());
      if (match?.[1] !== undefined && match[2] !== undefined) {
        saved = { id: match[1], path: match[2] };
        continue;
      }
      // The log footer ends the console block; it is shown as a link, not printed.
      const lines = item.text.replace(/\s+$/u, '').split('\n');
      const footer = LOG_LINE.exec(lines.at(-1)?.trim() ?? '');
      if (footer?.[1] !== undefined) {
        log = footer[1];
        lines.pop();
        if (lines.join('').trim() !== '') texts.push(lines.join('\n'));
      } else texts.push(item.text);
    } else if (
      item?.type === 'image' &&
      typeof item.data === 'string' &&
      typeof item.mimeType === 'string' &&
      IMAGE_TYPES.test(item.mimeType)
    ) {
      images.push({ mimeType: item.mimeType, data: item.data });
    }
  }
  // As po-core's toolResultTextLines: CRLF folded, tabs widened, trailing blank lines dropped.
  const lines = texts.join('\n').replaceAll('\r\n', '\n').replaceAll('\r', '\n').replaceAll('\t', '  ').split('\n');
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop();
  // Structured details name the script file; the footer text is the fallback for older transcripts.
  const script = record(record(result.details)?.script);
  if (typeof script?.specifier === 'string' && typeof script.path === 'string' && script.path !== '')
    saved = { id: script.specifier, path: script.path };
  return { lines, ...(saved === undefined ? {} : { saved }), ...(log === undefined ? {} : { log }), images };
}

/** Whether result text is a document, such as a report or a mermaid diagram, to draw rather than print. */
export function readsAsDocument(text: string): boolean {
  return DOCUMENT_LINE.test(text) && !headedData(text);
}

/** How an expanded exec result should be presented on screen. */
export type ExecOutputFormat = 'hashline' | 'json' | 'markdown' | 'code' | 'plain';

/** Classify exec output so hashline, JSON, markdown, and multi-line logs each render with the right component. */
export function execOutputFormat(text: string): ExecOutputFormat {
  if (HASHLINE_LINE.test(text)) return 'hashline';
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // Not valid JSON; fall through to markdown/code classification.
    }
  }
  if (readsAsDocument(text) || MARKDOWN_STRUCTURE.test(text)) return 'markdown';
  if (text.includes('\n')) return 'code';
  return 'plain';
}
/** Headings over nothing but JSON, such as an id printed above a record: data with labels, not a document. */
function headedData(text: string): boolean {
  const sections = text
    .split(/^#{1,6} .*$/mu)
    .map((section) => section.trim())
    .filter((section) => section !== '');
  return (
    sections.length > 0 &&
    sections.every((section) => {
      try {
        JSON.parse(section);
        return true;
      } catch {
        return false;
      }
    })
  );
}

/** The labelled lines discover puts before a namespace's declarations: its guide, owner and related lookup. */
export interface DiscoverHint {
  label: 'Guide' | 'Owner' | 'Related';
  value: string;
}

/** A discover result split into its leading hints and the declarations after them. */
export function discoverView(output: string): { hints: DiscoverHint[]; body: string } {
  const lines = output.split('\n');
  const hints: DiscoverHint[] = [];
  for (const line of lines) {
    const match = DISCOVER_HINT.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) break;
    hints.push({ label: match[1] as DiscoverHint['label'], value: match[2] });
  }
  return { hints, body: lines.slice(hints.length).join('\n') };
}

/** The header line for discover: what was asked for, as a sentence. */
export function discoverSummary(args: Readonly<Record<string, unknown>>, t?: Translate): string {
  const say = t ?? english;
  if (typeof args.namespace === 'string' && args.namespace !== '')
    return say('codemode.ui.toolsInNamespace', 'Tools in {namespace}', { namespace: args.namespace });
  if (typeof args.query === 'string' && args.query !== '')
    return say('codemode.ui.searchToolsFor', 'Search tools for "{query}"', { query: clip(args.query, SUMMARY_MAX) });
  return say('codemode.ui.availableToolsAndScripts', 'Available tools and scripts');
}

/** A rail note under the calls, always shown: what was blocked, what failed review, what waits on the person. */
export interface ExecNote {
  tone: 'accent' | 'info' | 'error';
  text: string;
}

export type ExecTone = 'running' | 'ok' | 'error' | 'info' | 'accent' | 'neutral';

export interface ExecState {
  tone: ExecTone;
  /** The header badge; undefined leaves the tone's own word. */
  badge?: string;
  /** Set when the call handed its script to the background: the script's id and where it is now. */
  detached?: { id: string; script?: BackgroundScriptView; recent?: RecentBackgroundScriptView };
  /** Set when someone stopped the script: its error is the stop, so it reads quiet, never red. */
  stopped?: true;
  notes: ExecNote[];
}

function names(list: unknown, key: string): string[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const value = record(entry)?.[key];
    return typeof value === 'string' && value !== '' ? [value] : [];
  });
}

/**
 * What the card says happened, from the structured details only. A stop or a timeout outranks a plain failure,
 * a failure outranks an approval, and a background handoff reads as where the script is now, never Completed.
 */
function recentOutcomeState(
  outcome: BackgroundScriptOutcome,
  say: Translate,
): { tone: ExecTone; badge: string; stopped?: true } {
  switch (outcome) {
    case 'completed':
      return { tone: 'ok', badge: say('codemode.ui.completedLabel', 'Completed') };
    case 'stopped':
      return { tone: 'neutral', badge: say('codemode.ui.stoppedLabel', 'Stopped'), stopped: true };
    case 'timed-out':
      return { tone: 'error', badge: say('codemode.ui.timedOutLabel', 'Timed out') };
    case 'approval-pending':
      return { tone: 'accent', badge: say('codemode.ui.sentForApprovalLabel', 'Sent for approval') };
    case 'review-failed':
      return { tone: 'error', badge: say('codemode.ui.reviewFailedLabel', 'Review failed') };
    case 'blocked':
      return { tone: 'info', badge: say('codemode.ui.callBlockedLabel', 'Call blocked') };
    case 'failed':
      return { tone: 'error', badge: say('codemode.ui.failedLabel', 'Failed') };
  }
}

export function execState(
  result: ToolResultView | null,
  {
    running,
    isError,
    scripts = [],
    recent = [],
    now = Date.now(),
  }: {
    running: boolean;
    isError: boolean;
    scripts?: readonly BackgroundScriptView[];
    recent?: readonly RecentBackgroundScriptView[];
    now?: number;
  },
  t?: Translate,
): ExecState {
  const say = t ?? english;
  const details = record(result?.details);
  const failure = record(details?.failure);
  const approvals = names(details?.approvals, 'name');
  const rejections = Array.isArray(details?.rejections) ? details.rejections.map(record) : [];
  const blocked = rejections.flatMap((entry) =>
    entry?.ran !== true && typeof entry?.operation === 'string' ? [entry.operation] : [],
  );
  const failedReview = rejections.flatMap((entry) =>
    entry?.ran === true && typeof entry.operation === 'string' ? [entry.operation] : [],
  );
  const notes: ExecNote[] = [];
  if (approvals.length > 0)
    notes.push({
      tone: 'accent',
      text: say('codemode.ui.approvalRequestedNote', 'Approval requested: {names} (see Activity)', {
        names: approvals.join(', '),
      }),
    });
  if (blocked.length > 0)
    notes.push({
      tone: 'info',
      text: say('codemode.ui.blockedNote', 'Blocked (nothing ran): {ops}', { ops: blocked.join(', ') }),
    });
  if (failedReview.length > 0)
    notes.push({
      tone: 'error',
      text: say('codemode.ui.failedReviewNote', 'Failed review (the call ran): {ops}', {
        ops: failedReview.join(', '),
      }),
    });

  if (running) return { tone: 'running', notes };
  if (failure?.kind === 'aborted')
    return { tone: 'neutral', badge: say('codemode.ui.stoppedLabel', 'Stopped'), stopped: true, notes };
  if (failure?.kind === 'timeout')
    return { tone: 'error', badge: say('codemode.ui.timedOutLabel', 'Timed out'), notes };
  if (isError) return { tone: 'error', notes };
  if (approvals.length > 0)
    return { tone: 'accent', badge: say('codemode.ui.sentForApprovalLabel', 'Sent for approval'), notes };
  if (typeof details?.id === 'string' && details.id !== '') {
    const id = details.id;
    const script = scripts.find((entry) => entry.id === id);
    if (script !== undefined) {
      return {
        tone: 'running',
        badge:
          script.status === 'reporting'
            ? say('codemode.ui.wrappingUpProgress', 'Wrapping up…')
            : say('codemode.ui.inBackgroundLabel', 'In background'),
        detached: { id, script },
        notes,
      };
    }
    const retained = recent.find((entry) => entry.id === id && Date.parse(entry.expiresAt) > now);
    if (retained !== undefined) {
      const resolved = recentOutcomeState(retained.outcome, say);
      return {
        tone: resolved.tone,
        badge: resolved.badge,
        ...(resolved.stopped ? { stopped: true } : {}),
        detached: { id, recent: retained },
        notes,
      };
    }
    return {
      tone: 'info',
      badge: say('codemode.ui.movedToBackgroundLabel', 'Moved to background'),
      detached: { id },
      notes,
    };
  }
  if (failedReview.length > 0)
    return { tone: 'error', badge: say('codemode.ui.reviewFailedLabel', 'Review failed'), notes };
  if (blocked.length > 0) return { tone: 'info', badge: say('codemode.ui.callBlockedLabel', 'Call blocked'), notes };
  return { tone: 'ok', notes };
}

/** A failed script's error on one line: the line naming the failure's reason, else the first line. */
export function execErrorLine(result: ToolResultView | null): string {
  const reason = record(record(result?.details)?.failure)?.reason;
  const lines = execResultView(result)
    .lines.map((line) => line.trim())
    .filter((line) => line !== '');
  const named = typeof reason === 'string' ? lines.find((line) => line.startsWith(`${reason}:`)) : undefined;
  return clip(named ?? lines[0] ?? '', SUMMARY_MAX);
}

/**
 * What an exec_cancel call says, built from its args and the `{ id, status }` it returns: the stopped
 * script's name when the page still knows it, and a badge for where the stop landed.
 */
export function execCancelView(
  args: Readonly<Record<string, unknown>>,
  result: ToolResultView | null,
  { running, isError, scripts = [] }: { running: boolean; isError: boolean; scripts?: readonly BackgroundScriptView[] },
  t?: Translate,
): { tone: ExecTone; badge?: string; summary: string; reason?: string } {
  const say = t ?? english;
  const id = typeof args.id === 'string' ? args.id : '';
  const label = scripts.find((entry) => entry.id === id)?.label;
  const summary =
    label === undefined
      ? say('codemode.ui.stopScriptId', 'Stop script {id}', { id: clip(id, SHORT_ID) })
      : say('codemode.ui.stopName', 'Stop {name}', { name: execSummary({ code: label }, say) });
  const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? { reason: args.reason.trim() } : {};
  if (running) return { tone: 'running', badge: say('codemode.ui.stoppingProgress', 'Stopping…'), summary, ...reason };
  if (isError) return { tone: 'error', badge: say('codemode.ui.failedLabel', 'Failed'), summary, ...reason };
  let status: unknown;
  try {
    status = record(JSON.parse(execResultView(result).lines.join('\n')))?.status;
  } catch {
    status = undefined;
  }
  if (status === 'finished')
    return { tone: 'neutral', badge: say('codemode.ui.notRunningLabel', 'Not running'), summary, ...reason };
  return { tone: 'ok', badge: say('codemode.ui.stopRequestedLabel', 'Stop requested'), summary, ...reason };
}

/** A call's error on one line, for the rail. */
export function callErrorLine(error: string): string {
  return clip(error.trim().split('\n')[0] ?? '', SUMMARY_MAX);
}

/**
 * What a script's recorded calls leave in the conversation: each call's owning tool says it, so exec itself
 * stays one compact entry and parses no one else's arguments. Without a resolver, nothing.
 */
export function execActivity({
  result,
  toolActivity,
}: Pick<ToolMessageRenderProps, 'result' | 'toolActivity'>): string[] {
  if (toolActivity === undefined) return [];
  return execCalls(result?.details).flatMap((call) =>
    call.tool === undefined
      ? []
      : toolActivity({ toolName: call.tool, args: call.args, result: call.result ?? null, isError: !call.ok }),
  );
}
