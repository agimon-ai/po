import { redactGoalEvidence, type ReviewGoalRevision } from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect } from 'effect';

import type { ReviewServiceOptions } from './type';

const LIMIT = 4096;
const MAX_CHARS = 8_000_000;
const ID = /^[\w|.-]{1,256}$/u;
const safeId = (value: string) => ID.test(value) && redactGoalEvidence(value) === value;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function text(content: unknown) {
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part: unknown) =>
              record(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
            )
            .join('\n')
        : '';
  return redactGoalEvidence(raw);
}

function argumentsText(args: Record<string, unknown>) {
  return JSON.stringify(args, (key, value: unknown) => {
    if (
      /^(?:data|images?|attachments?|files|env|headers|credentials|thinking|reasoning|signature|base64)$/iu.test(key) ||
      /token|passw|secret|cookie|authorization|api[_-]?key/iu.test(key)
    )
      return '[omitted]';
    if (record(value) && ['image', 'attachment', 'thinking', 'reasoning'].includes(String(value.type)))
      return '[omitted]';
    return typeof value === 'string' ? redactGoalEvidence(value) : value;
  });
}

type Row = {
  kind: string;
  body: string;
  pair?: { id: string; tool: string; input: string; failed: boolean; status: string };
};

async function* cancellable(
  entries: AsyncIterable<Record<string, unknown>>,
  signal: AbortSignal,
  runEffect: NonNullable<ReviewServiceOptions['runEffect']>,
) {
  const iterator = entries[Symbol.asyncIterator]();
  let done = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await runEffect(
        Effect.tryPromise({
          try: () => iterator.next(),
          catch: (error) => error,
        }),
        signal,
      );
      if (next.done) {
        done = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!done) void iterator.return?.().catch(() => undefined);
  }
}

/** Snapshot only the host's current branch. History is newest first, including pre-compaction entries. */
export async function readHistory(
  execution: ReviewServiceOptions['execution'],
  goal: ReviewGoalRevision,
  subject: string,
  signal: AbortSignal,
  runEffect?: ReviewServiceOptions['runEffect'],
) {
  if (!runEffect) throw new Error('Review runtime is unavailable.');
  const resume = subject === 'goal.resume';
  const rows: Row[] = [];
  const results = new Map<
    string,
    { tool: string; resultId?: string; output: string; isError: boolean; exitCode?: number }
  >();
  const plans = new Map<string, string>();
  const seen = new Set<string>();
  let boundary = -1;
  let count = 0;
  let size = 0;
  let closed = false;
  try {
    for await (const entry of cancellable(
      execution.session.entriesNewestFirst({ limit: LIMIT + 1 }),
      signal,
      runEffect,
    )) {
      signal.throwIfAborted();
      if (++count > LIMIT || size > MAX_CHARS) break;
      if (entry.type === 'custom' && entry.customType === 'goal-state') {
        if (closed) continue;
        const current = record(entry.data) && entry.data.goal;
        if (
          !record(current) ||
          current.id !== goal.id ||
          current.text !== goal.text ||
          current.startedAt !== goal.startedAt ||
          (boundary < 0 && resume !== (current.status === 'blocked'))
        ) {
          closed = true;
          if (boundary < 0) break;
          continue;
        }
        boundary = rows.length;
        if (resume) closed = true;
        continue;
      }
      if (entry.type === 'custom' && entry.customType === 'plan-review' && record(entry.data)) {
        const { decision, sessionId, path, revision } = entry.data;
        if (
          decision === 'exit' &&
          sessionId === execution.sessionId &&
          typeof path === 'string' &&
          typeof revision === 'string'
        ) {
          size += path.length + revision.length;
          if (size > MAX_CHARS) break;
          plans.set(path, revision);
          rows.push({ kind: 'approved plan reference (context only)', body: text(path + ' ' + revision) });
        }
        continue;
      }
      if (entry.type === 'custom' && entry.customType === 'plan-document' && record(entry.data)) {
        const { path, content } = entry.data;
        if (typeof path === 'string' && typeof content === 'string' && plans.has(path)) {
          size += content.length;
          if (size > MAX_CHARS) break;
          if (sha256(content) === plans.get(path))
            rows.push({ kind: 'approved plan (context only)', body: text(content) });
          plans.delete(path);
        }
        continue;
      }
      const msg = entry.message;
      if (entry.type !== 'message' || !record(msg)) continue;
      if (msg.role === 'user' || msg.role === 'assistant') {
        const body = text(msg.content);
        size += body.length;
        if (size > MAX_CHARS) break;
        if (body) rows.push({ kind: msg.role + ' (context only)', body });
      }
      if (closed) continue;
      if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string' && safeId(msg.toolCallId)) {
        const id = msg.toolCallId;
        if (seen.has(id)) {
          results.delete(id);
          continue;
        }
        seen.add(id);
        if (typeof msg.toolName !== 'string' || !safeId(msg.toolName) || typeof msg.isError !== 'boolean') continue;
        const output = text(msg.content);
        const exitCode = record(msg.details) ? (msg.details.exitCode ?? msg.exitCode) : msg.exitCode;
        size += output.length;
        if (size > MAX_CHARS) break;
        results.set(id, {
          tool: msg.toolName,
          ...(typeof entry.id === 'string' && safeId(entry.id) ? { resultId: entry.id } : {}),
          output,
          isError: msg.isError,
          ...(typeof exitCode === 'number' ? { exitCode } : {}),
        });
      }
      if (msg.role === 'assistant' && Array.isArray(msg.content))
        for (const call of msg.content as unknown[]) {
          if (!record(call) || call.type !== 'toolCall' || typeof call.id !== 'string') continue;
          const result = results.get(call.id);
          results.delete(call.id);
          if (
            !result ||
            result.tool !== call.name ||
            !record(call.arguments) ||
            (!result.output.trim() && result.exitCode === undefined)
          )
            continue;
          const input = argumentsText(call.arguments);
          size += input.length;
          if (size > MAX_CHARS) break;
          const { tool, output, isError, exitCode } = result;
          const failed = isError || (exitCode !== undefined && exitCode !== 0);
          rows.push({
            kind: 'execution',
            body: output,
            pair: {
              id: call.id,
              tool,
              input,
              failed,
              status: JSON.stringify({ resultId: result.resultId, isError, exitCode }),
            },
          });
        }
      if (size > MAX_CHARS) break;
    }
  } catch {
    signal.throwIfAborted();
    throw new Error('Session history could not be read. Restore access and retry.');
  }
  signal.throwIfAborted();
  if (size > MAX_CHARS || count > LIMIT) {
    if (boundary < 0) throw new Error('Review limit reached before finding the objective revision.');
    rows.push({ kind: 'limit', body: 'Older history truncated at the review limit.' });
  }
  const visible = rows.filter((row, i) => !row.pair || i < boundary);
  if (boundary < 0 || !visible.some((row) => row.pair))
    throw new Error(
      resume
        ? 'No fresh paired execution after the blocker.'
        : 'No paired execution in this session and objective revision.',
    );
  return visible;
}

export function historyTools(rows: Row[], subject: string) {
  const inspected = new Set<string>();
  const read = (name: string, args: unknown) => {
    if (!record(args)) throw new Error('Invalid history query.');
    const offset = args.offset ?? 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
      throw new Error('Invalid history offset.');
    if (name === 'history_inspect') {
      if (typeof args.index !== 'number' || !Number.isSafeInteger(args.index)) throw new Error('Invalid history row.');
      const row = rows[args.index];
      if (!row) return 'Unknown row. Page history for valid indexes.';
      const { pair, body } = row;
      const header = pair ? [pair.id, pair.tool, pair.status].join(' ') : row.kind;
      const page = (value: string) => ({ text: value.slice(offset, offset + 2400), length: value.length });
      if (pair && offset === 0) inspected.add(pair.id);
      return JSON.stringify({ header, ...(pair ? { input: page(pair.input) } : {}), output: page(body) });
    }
    const query = name === 'history_search' && typeof args.query === 'string' ? args.query.toLowerCase() : '';
    const items = [];
    let index = offset;
    for (; index < rows.length && items.length < 6; index++) {
      const { kind, body, pair } = rows[index]!;
      const value = pair ? [pair.id, pair.tool, pair.status, pair.input, body].join(' ') : body;
      const match = value.toLowerCase().indexOf(query);
      if (match < 0) continue;
      const outputStart = value.length - body.length;
      const start = match >= outputStart ? outputStart : pair ? outputStart - pair.input.length - 1 : 0;
      items.push({
        index,
        kind,
        inspectOffset: Math.max(0, match - start - 100),
        excerpt: value.slice(Math.max(0, match - 100), match + 400),
      });
    }
    return JSON.stringify({ items, next: index < rows.length ? index : null });
  };
  const references = () => {
    const refs = rows.flatMap(({ pair }, index) => {
      if (!pair || !inspected.has(pair.id)) return [];
      if (
        subject !== 'goal.block' &&
        (pair.failed ||
          rows
            .slice(0, index)
            .some(({ pair: newer }) => newer?.failed && newer.tool === pair.tool && newer.input === pair.input))
      )
        return [];
      return [pair.id];
    });
    if (!refs.length)
      throw new Error(
        subject === 'goal.resume'
          ? 'Inspect a fresh successful execution after the blocker.'
          : 'No eligible execution inspected. Verify original calls and results, including later failures.',
      );
    return refs;
  };
  return { read, references };
}
