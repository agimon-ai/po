import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE } from '@agimon-ai/po-core/profileIdentity';

import {
  EXTRACTION_COOLDOWN_MS,
  EXTRACTION_INPUT_MAX,
  EXTRACTION_MAX_TOKENS,
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACTION_TIMEOUT_MS,
  MEMORY_BODY_MAX,
  MEMORY_TITLE_MAX,
} from '../../constants/profileMemory';
import { redactSecrets } from '../secretRedaction';
import type { ProfileMemoryExtraction, ProfileMemoryExtractionOptions } from './type';

const ROOT_CURSOR = 'root';

function protectedMessage(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { api, provider, destination, journal, sourceJournal, quotes } = value as Record<string, unknown>;
  return (
    api === 'consult' ||
    provider === 'consult' ||
    destination === 'people_only' ||
    journal === 'people_only' ||
    sourceJournal === 'people_only' ||
    (Array.isArray(quotes) && quotes.some((quote) => quote?.sourceJournal === 'people_only'))
  );
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

/** Human turns plus the final assistant reply, oldest first. Tool calls and results are never sent. */
function transcript(newestFirst: readonly Record<string, unknown>[]): string {
  const lines: string[] = [];
  let assistant = true;
  for (const entry of newestFirst) {
    const message = entry.message as { role?: string; content?: unknown } | undefined;
    const text = messageText(message?.content).trim();
    if (!text) continue;
    if (message?.role === 'user') lines.push(`User: ${text}`);
    else if (message?.role === 'assistant' && assistant) {
      assistant = false;
      lines.push(`Assistant: ${text}`);
    }
  }
  return lines.reverse().join('\n\n').slice(-EXTRACTION_INPUT_MAX);
}

function parseEntry(raw: string): { title: string; body: string } | undefined {
  const parsed: unknown = JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  if (typeof parsed !== 'object' || parsed === null) throw new Error('Memory extraction returned a non-object');
  const { title, body } = parsed as Record<string, unknown>;
  if (typeof title !== 'string' || typeof body !== 'string') throw new Error('Memory extraction returned a bad shape');
  if (!body.trim()) return undefined;
  return { title: title.trim().slice(0, MEMORY_TITLE_MAX) || 'Untitled', body: body.trim().slice(0, MEMORY_BODY_MAX) };
}

export function createProfileMemoryExtraction(options: ProfileMemoryExtractionOptions): ProfileMemoryExtraction {
  const { store, runtime, now = Date.now } = options;
  let inflight: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let lastProfile: string | undefined;

  const run = async (
    execution: PoHeadlessExecutionContext,
    profile: string,
    generation: number,
    env: string[],
    selectionSignal: AbortSignal,
  ) => {
    const sourceKey = execution.sessionId;
    const fresh: Record<string, unknown>[] = [];
    let newest: string | undefined;
    const grant = store.hosted?.grant(profile);
    if (store.hosted && grant?.aborted !== false) return;
    const state = await store.readSource(profile, sourceKey);
    // During the same profile's cooldown nothing below commits or extracts, so skip the history walk, which reads
    // every message back to the cursor on each settle. A missing cursor is reset once the cooldown has passed.
    if (state && lastProfile === profile && now() - state.lastRunAt < EXTRACTION_COOLDOWN_MS) return;
    let found = false;
    let hitDifferentProfile = false;
    let cutAtSameProfileMarker: number | undefined;
    for await (const entry of execution.session.entriesNewestFirst()) {
      if (typeof entry.id !== 'string') continue;
      if (entry.type === 'message') {
        if (protectedMessage(entry) || protectedMessage(entry.message)) continue;
        newest ??= entry.id;
        if (!state) break;
        if (entry.id === state.cursor) {
          found = true;
          break;
        }
        if (!hitDifferentProfile) fresh.push(entry);
        continue;
      }
      if (!state) continue;
      if (entry.id === state.cursor) {
        found = true;
        break;
      }
      if (!hitDifferentProfile && entry.type === 'custom' && entry.customType === PO_PROFILE_IDENTITY_ENTRY_TYPE) {
        if ((entry.data as { profile?: unknown } | undefined)?.profile === profile) {
          cutAtSameProfileMarker = fresh.length;
        } else {
          fresh.length = cutAtSameProfileMarker ?? 0;
          hitDifferentProfile = true;
        }
      }
    }
    if (grant && (grant.aborted || grant !== store.hosted?.grant(profile))) return;
    const head = newest ?? ROOT_CURSOR;
    // First sight or a missing cursor: start from now instead of reading history nobody asked to keep.
    if (!state) {
      await store.initSource(profile, sourceKey, head);
      return;
    }
    const epoch = await store.epoch(profile);
    // Turns written under another profile are skipped, never sent to this profile's memory.
    if (!found || lastProfile !== profile || fresh.length === 0 || now() - state.lastRunAt < EXTRACTION_COOLDOWN_MS) {
      if (!found || lastProfile !== profile) {
        await store.commitExtraction(profile, {
          sourceKey,
          expectedEpoch: epoch,
          expectedCursor: state.cursor,
          nextCursor: head,
        });
      }
      return;
    }
    const model = execution.model ? `${execution.model.provider}/${execution.model.id}` : undefined;
    if (!model || !execution.textCompletion?.available(model)) return;
    const input = redactSecrets(transcript(fresh), env);
    if (!input) return;
    if (grant && (grant.aborted || grant !== store.hosted?.grant(profile))) return;
    controller = new AbortController();
    const raw = await execution.textCompletion.complete(model, {
      systemPrompt: EXTRACTION_SYSTEM_PROMPT,
      input,
      maxTokens: EXTRACTION_MAX_TOKENS,
      signal: AbortSignal.any([
        controller.signal,
        selectionSignal,
        ...(grant ? [grant] : []),
        AbortSignal.timeout(EXTRACTION_TIMEOUT_MS),
      ]),
      recordUsage: true,
    });
    if (grant && (grant.aborted || grant !== store.hosted?.grant(profile))) return;
    if (runtime.readSelection().generation !== generation) return;
    const entry = parseEntry(raw);
    await store.commitExtraction(profile, {
      sourceKey,
      expectedEpoch: epoch,
      expectedCursor: state.cursor,
      nextCursor: head,
      ...(entry ? { entry: redactSecrets(entry, env) } : {}),
    });
  };

  return {
    settle(execution) {
      if (inflight || !options.automatic()) return;
      const selection = runtime.readSelection();
      const profile = selection.profileName;
      if (profile === undefined) return;
      inflight = run(execution, profile, selection.generation, Object.values(selection.env ?? {}), selection.signal)
        .catch((error: unknown) => options.onError(error, execution))
        .finally(() => {
          lastProfile = profile;
          controller = undefined;
          inflight = undefined;
        });
    },
    dispose() {
      controller?.abort();
    },
  };
}
