import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { extractCompactionNotes, listCompactionNotes, readCompactionNote } from '../compactionHistory';
import type { CompactionNoteListOptions, CompactionNoteReadOptions } from '../compactionHistory/type';
import type { CompactionPolicyEntry } from '../compactionPolicy';
import { eligibleMessages, resolveAnchors } from '../messageAnchors';
import type { AnchorMessage } from '../messageAnchors/type';
import { validateCompactOptions } from '../nativeAutocompact/curation';
import type { AutocompactAccess } from './type';

const declarations = `declare const autocompact: {
  /** Inspect cycle, phase, latest note and anchor budget. */
  status(): Promise<AutocompactStatus>;
  /** Search active-branch compaction notes newest first by literal text. Limit 1-100. */
  list(options?: {query?: string; kind?: 'summary' | 'checkpoint'; cursor?: string; limit?: number}): Promise<AutocompactList>;
  /** Read a note by entryId, in UTF-16 units. Limit 1-16000. */
  read(options: {entryId: string; offset?: number; limit?: number}): Promise<AutocompactRead>;
  /** Inspect active anchors and optionally recent eligible message previews. Candidate limit 1-50. */
  anchors(options?: {includeCandidates?: boolean; limit?: number}): Promise<AutocompactAnchors>;
  /** Main agent outside Plan only: preserve an eligible message on this branch. */
  anchor(options: {entryId: string}): Promise<AutocompactMutation>;
  /** Main agent outside Plan only: remove an active anchor. */
  unanchor(options: {entryId: string}): Promise<AutocompactMutation>;
  /** Main assistant foreground only, outside Plan mode: synchronously compact curated context. */
  compact(options?: {prompt?: string; context?: {dropIds: string[]; selectIds?: never} | {selectIds: string[]; dropIds?: never}}): Promise<AutocompactCompactResult>;
};
interface AutocompactNote { entryId: string; kind: 'summary' | 'checkpoint'; epoch: number; checkpoint?: number; source: 'compact' | 'autocompact'; pass?: number; tokensBefore?: number; timestamp?: string }
interface AutocompactStatus { cycle: number; phase: string; latest?: AutocompactNote; budget?: AutocompactBudget }
interface AutocompactList { items: AutocompactNote[]; nextCursor?: string }
interface AutocompactRead extends AutocompactNote { body: string; offset: number; total: number; nextOffset?: number }
interface AutocompactBudget { limitTokens: number; usedTokens: number; truncated: string[]; references: string[]; omitted: string[] }
interface AutocompactMessage { entryId: string; role: 'user' | 'assistant'; text: string; timestamp?: number; truncated: boolean }
interface AutocompactAnchors { active: AutocompactMessage[]; candidates?: AutocompactMessage[]; budget?: AutocompactBudget }
interface AutocompactMutation { changed: boolean; entryId: string }
interface AutocompactCompactResult { entryId: string; summarized: number; model: string }`;

type Warn = (message: string) => void;

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function invalidArgs(message: string): Error {
  return coded(message, 'member/invalid_args');
}

/** Rejects a non-object; ignores extra fields with a note, since dropping them cannot change what the call does. */
function validate<T extends object>(options: T, keys: string[], warn: Warn): T {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw invalidArgs('Invalid autocompact options: expected an object. Check discover for accepted fields.');
  const extra = Object.keys(options).filter((key) => !keys.includes(key));
  let accepted = options;
  if (extra.length) {
    warn(`autocompact ignored unexpected field(s): ${extra.join(', ')}. Accepted: ${keys.join(', ')}.`);
    accepted = Object.fromEntries(Object.entries(options).filter(([key]) => keys.includes(key))) as T;
  }
  if (
    keys.includes('entryId') &&
    (!('entryId' in accepted) ||
      typeof accepted.entryId !== 'string' ||
      !accepted.entryId.trim() ||
      /[\\/]/.test(accepted.entryId))
  )
    throw invalidArgs('Use an entryId from this branch, not a path.');
  return accepted;
}

/** Drops unknown compact options with a note, then runs the strict validator and codes its rejections. */
function compactOptions(args: unknown[], warn: Warn) {
  const [first, ...rest] = args;
  if (rest.some((value) => value !== undefined)) warn('autocompact.compact ignored extra arguments after the options.');
  let raw = first;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const extra = Object.keys(raw).filter((key) => key !== 'prompt' && key !== 'context');
    if (extra.length) {
      warn(`autocompact.compact ignored unexpected option(s): ${extra.join(', ')}. Accepted: prompt, context.`);
      raw = Object.fromEntries(Object.entries(raw).filter(([key]) => key === 'prompt' || key === 'context'));
    }
  }
  try {
    return validateCompactOptions(raw === undefined ? [] : [raw]);
  } catch (error) {
    throw invalidArgs(error instanceof Error ? error.message : String(error));
  }
}

function preview(message: AnchorMessage) {
  // safety-cap: anchor candidate preview excerpt bound (512 chars; callers use autocompact.read for full text)
  return { ...message, text: message.text.slice(0, 512), truncated: message.text.length > 512 };
}

export function createAutocompactNamespace(
  access: AutocompactAccess,
  sessionId: string,
  available: () => boolean,
): PoCodemodeNamespace {
  return {
    name: 'autocompact',
    access: {
      effect: 'read',
      members: {
        anchor: { effect: 'session' },
        unanchor: { effect: 'session' },
        compact: { caller: 'main', effect: 'session' },
      },
    },
    summary: 'Recover compaction notes and checkpoints or anchor messages on this session branch.',
    portable: true,
    declarations,
    bind(run) {
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const warn: Warn = (message) => run.note?.(message);
      function check() {
        run.signal.throwIfAborted();
        run.operationSignal?.throwIfAborted();
        if (!sessionId || run.sessionId !== sessionId) throw new Error('Wrong autocompact session');
        if (disposed || !available()) throw new Error('Autocompact is no longer available');
      }
      async function snapshot() {
        check();
        const state = await access.snapshot();
        check();
        return { ...state, entries: state.entries as readonly CompactionPolicyEntry[] };
      }
      const mutate = (action: 'anchor' | 'unanchor') => async (options: { entryId: string }) => {
        check();
        if (run.caller !== 'main')
          throw Object.assign(new Error('Only the main agent can change anchors.'), { code: 'gate/subagent_refused' });
        const accepted = validate(options, ['entryId'], warn);
        const result = await access.mutate(action, accepted.entryId, check);
        check();
        return { ...result };
      };
      return Object.assign(Object.create(null), {
        async status(...args: unknown[]) {
          if (args.some((value) => value !== undefined))
            warn('autocompact.status takes no arguments; they were ignored.');
          const { cycle, phase, budget, entries } = await snapshot();
          const note = extractCompactionNotes(entries).at(-1);
          const { body: _body, ...latest } = note ?? { body: '' };
          return { cycle, phase, ...(note && { latest }), ...(budget && { budget: structuredClone(budget) }) };
        },
        async list(options: CompactionNoteListOptions = {}) {
          const { kind, query, cursor, limit } = validate(options, ['kind', 'query', 'cursor', 'limit'], warn);
          if (
            (kind !== undefined && kind !== 'checkpoint' && kind !== 'summary') ||
            (query !== undefined && (typeof query !== 'string' || query.length > 4096)) ||
            (cursor !== undefined && typeof cursor !== 'string')
          )
            throw invalidArgs(
              "Invalid note filters or cursor: kind is 'summary' or 'checkpoint', query and cursor are strings.",
            );
          return listCompactionNotes((await snapshot()).entries, { kind, query, cursor, limit });
        },
        async read(options: CompactionNoteReadOptions) {
          const { entryId, offset, limit } = validate(options, ['entryId', 'offset', 'limit'], warn);
          return readCompactionNote((await snapshot()).entries, { entryId, offset, limit });
        },
        async anchors(options: { includeCandidates?: boolean; limit?: number } = {}) {
          const { includeCandidates = false, limit: requested = 10 } = validate(
            options,
            ['includeCandidates', 'limit'],
            warn,
          );
          if (typeof includeCandidates !== 'boolean' || typeof requested !== 'number' || !(requested >= 1))
            throw invalidArgs('Use a boolean includeCandidates and limit 1-50');
          const limit = Math.min(Math.floor(requested), 50);
          if (limit !== requested) warn(`autocompact.anchors used limit ${limit} instead of ${requested} (1-50).`);
          const { entries, budget } = await snapshot();
          return {
            active: resolveAnchors(entries).map(preview),
            ...(includeCandidates && { candidates: eligibleMessages(entries).slice(-limit).reverse().map(preview) }),
            ...(budget && { budget: structuredClone(budget) }),
          };
        },
        anchor: mutate('anchor'),
        unanchor: mutate('unanchor'),
        async compact(...args: unknown[]) {
          check();
          if (run.caller !== 'main')
            throw Object.assign(new Error('Only the main assistant can compact session context.'), {
              code: 'gate/subagent_refused',
            });
          if (run.background) {
            throw coded(
              'autocompact.compact requires foreground execution and cannot run in the background.',
              'gate/background_refused',
            );
          }
          if (typeof run.toolCallId !== 'string' || !run.toolCallId.trim()) {
            throw coded('autocompact.compact requires an active toolCallId.', 'member/capability_unavailable');
          }
          const options = compactOptions(args, warn);
          if (!access.compactActiveTool) {
            throw coded(
              'Synchronous active-tool compaction is not available on this host.',
              'member/capability_unavailable',
            );
          }
          const releaseForeground = run.holdForeground?.();
          try {
            check();
            const signal = run.operationSignal ? AbortSignal.any([run.signal, run.operationSignal]) : run.signal;
            const result = await access.compactActiveTool({
              ...options,
              toolCallId: run.toolCallId,
              signal,
              check,
            });
            check();
            return { entryId: result.entryId, summarized: result.summarized, model: result.model };
          } finally {
            releaseForeground?.();
          }
        },
      });
    },
  };
}
