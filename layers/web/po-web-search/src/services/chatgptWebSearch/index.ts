import type { PoWebSearchResult } from '@agimon-ai/po-core/headless';
import {
  CHATGPT_SIGN_IN_HINT,
  CodexBackendNetworkError,
  CodexBackendNotReadyError,
} from '@agimon-ai/po-core/sharedModels';
import { Effect } from 'effect';

import { ChatgptWebSearchError } from '../../dataTypes/webSearchErrors';
import type { ChatgptWebSearchClient, ChatgptWebSearchOptions, ChatgptWebSearchRequest } from './type';

const MAX_OUTPUT_TOKENS = 10_000; // Codex models.json tool truncation budget.
const MAX_COMMANDS_BYTES = 64 * 1024;
// Fits the layer's ~20k-character excerpt even when every character needs a six-byte JSON escape.
const MAX_CONVERSATION_BYTES = 256 * 1024;
const MAX_CONVERSATION_ITEMS = 16;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RESULTS = 100;
const LOGIN_MESSAGE = `Web search needs a ChatGPT sign-in. ${CHATGPT_SIGN_IN_HINT}`;
const INVALID_RESPONSE = 'Web search returned an invalid response.';
const FAILED = 'Web search request failed.';
const ACCESS = { cached: false, indexed: 'indexed', live: true } as const;
// ponytail: copy of Pi's defaultModelPerProvider['openai-codex'] (model-resolver.js), which Pi does not export.
// Used when the chat model is not a ChatGPT model; goes stale when Pi's catalog moves.
const DEFAULT_MODEL = 'gpt-6.1-sol';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Detaches caller data into plain JSON so the wire body is exactly what was validated. */
function boundedJson(value: unknown, limit: number, message: string): unknown {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new ChatgptWebSearchError({ message });
  }
  if (json === undefined || new TextEncoder().encode(json).byteLength > limit)
    throw new ChatgptWebSearchError({ message });
  return JSON.parse(json) as unknown;
}

function conversationInput(conversation: unknown) {
  if (conversation === undefined) return undefined;
  const message = 'Invalid web search conversation.';
  if (!Array.isArray(conversation) || conversation.length > MAX_CONVERSATION_ITEMS)
    throw new ChatgptWebSearchError({ message });
  const items = boundedJson(conversation, MAX_CONVERSATION_BYTES, message) as unknown[];
  if (items.length === 0) return undefined;
  return items.map((item) => {
    if (
      !record(item) ||
      (item.role !== 'user' && item.role !== 'assistant') ||
      typeof item.text !== 'string' ||
      !item.text
    )
      throw new ChatgptWebSearchError({ message });
    return {
      type: 'message',
      role: item.role,
      content: [{ type: item.role === 'user' ? 'input_text' : 'output_text', text: item.text }],
    };
  });
}

function prepareBody(request: ChatgptWebSearchRequest, options: ChatgptWebSearchOptions): string {
  if (!record(request.commands) || Object.keys(request.commands).length === 0)
    throw new ChatgptWebSearchError({ message: 'Invalid web search commands.' });
  const commands = boundedJson(request.commands, MAX_COMMANDS_BYTES, 'Invalid web search commands.');
  const input = conversationInput(request.conversation);
  if (!Object.hasOwn(ACCESS, request.access))
    throw new ChatgptWebSearchError({ message: 'Invalid web search access mode.' });
  const model = request.model ?? options.model?.() ?? DEFAULT_MODEL;
  if (typeof model !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(model))
    throw new ChatgptWebSearchError({ message: 'Invalid web search model.' });
  const sessionId = request.sessionId ?? options.sessionId;
  if (typeof sessionId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(sessionId))
    throw new ChatgptWebSearchError({ message: 'Invalid web search session.' });
  return JSON.stringify({
    id: sessionId,
    model,
    ...(input ? { input } : {}),
    commands,
    settings: { allowed_callers: ['direct'], external_web_access: ACCESS[request.access] },
    max_output_tokens: MAX_OUTPUT_TOKENS,
  });
}

/** Effect-based ChatGPT web search client over the host-guarded Codex backend transport. */
export function createChatgptWebSearchClient(options: ChatgptWebSearchOptions): ChatgptWebSearchClient {
  const { backend } = options;

  return {
    available: backend.available,
    search: (request: ChatgptWebSearchRequest): Effect.Effect<PoWebSearchResult, Error> =>
      Effect.gen(function* () {
        const body = yield* Effect.try({
          try: () => prepareBody(request, options),
          catch: (error) =>
            error instanceof ChatgptWebSearchError
              ? error
              : new ChatgptWebSearchError({ message: error instanceof Error ? error.message : String(error) }),
        });

        const response = yield* backend
          .request({
            path: 'alpha/search',
            method: 'POST',
            headers: {
              originator: 'po_web_search',
              'User-Agent': '@agimon-ai/po-web-search',
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body,
            maxResponseBytes: MAX_RESPONSE_BYTES,
            loginMessage: LOGIN_MESSAGE,
          })
          .pipe(
            Effect.mapError((error) => {
              if (error instanceof CodexBackendNetworkError) {
                return new ChatgptWebSearchError({ message: FAILED });
              }
              if (error instanceof CodexBackendNotReadyError) {
                return new ChatgptWebSearchError({ message: error.message });
              }
              return error instanceof Error ? error : new ChatgptWebSearchError({ message: String(error) });
            }),
          );

        if (!response.ok) {
          if (response.status === 403) {
            return yield* new ChatgptWebSearchError({
              message: 'Web search is not available for this ChatGPT account.',
            });
          }
          if (response.status === 429) {
            const retry = response.headers['retry-after'];
            return yield* new ChatgptWebSearchError({
              message: `Web search quota reached.${retry && /^\d{1,6}$/.test(retry) ? ` Try again in ${retry} seconds.` : ''}`,
            });
          }
          return yield* new ChatgptWebSearchError({
            message: `Web search request failed (HTTP ${response.status}).`,
          });
        }

        const payload = response.json;
        if (!record(payload) || typeof payload.output !== 'string') {
          return yield* new ChatgptWebSearchError({ message: INVALID_RESPONSE });
        }
        const output = payload.output.trim() ? payload.output : 'Web search returned no results.';
        // `results` is display-only, so a malformed list is dropped rather than failing the search.
        const results =
          Array.isArray(payload.results) && payload.results.length <= MAX_RESULTS && payload.results.every(record)
            ? payload.results
            : undefined;
        return results ? { output, results } : { output };
      }),
  };
}

export type { ChatgptWebSearchClient, ChatgptWebSearchOptions, ChatgptWebSearchRequest } from './type';
