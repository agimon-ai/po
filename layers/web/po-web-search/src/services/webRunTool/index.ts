import {
  isPoFeatureAuthError,
  PoFeatureAuthError,
  type PoHeadlessExecutionContext,
  type PoHeadlessTool,
  type PoWebSearchService,
} from '@agimon-ai/po-core/headless';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import { Effect } from 'effect';

import {
  DEFAULT_WEB_SEARCH_ACCESS,
  WEB_RUN_DESCRIPTION,
  WEB_RUN_NAME,
  WEB_SEARCH_ACCESS_ENV,
  WEB_SEARCH_LOGIN_MESSAGE,
} from '../../constants/webRun';
import { InvalidWebSearchAccess } from '../../dataTypes/webSearchErrors';
import { WebRunParamsSchema, type WebRunParams } from '../../schemas/webRun';
import { recentConversation } from '../recentConversation';
import type { WebRunDetails, WebRunSource, WebSearchAccess } from './type';

const ACCESS_MODES: readonly WebSearchAccess[] = ['cached', 'indexed', 'live'];
const MAX_SOURCES = 20;
const MAX_URL = 2048;
// safety-cap: bound source title metadata
const WEB_SOURCE_TITLE_SAFETY_CHARS = 300;
const WEB_RUN_MODEL_MAX_CHARS = 32_000;

function accessMode(
  environment: Readonly<Record<string, string | undefined>>,
): Effect.Effect<WebSearchAccess, InvalidWebSearchAccess> {
  const value = environment[WEB_SEARCH_ACCESS_ENV]?.trim() || DEFAULT_WEB_SEARCH_ACCESS;
  const access = ACCESS_MODES.find((mode) => mode === value);
  return access
    ? Effect.succeed(access)
    : Effect.fail(
        new InvalidWebSearchAccess({ message: `${WEB_SEARCH_ACCESS_ENV} must be cached, indexed, or live.` }),
      );
}

/** Only the excerpt sent to the same OpenAI account the chat already uses; other providers send commands only. */
function conversationFor(context: PoHeadlessExecutionContext) {
  if (context.model?.provider !== 'openai-codex' || !context.session.contextMessages) return Effect.undefined;
  // History is optional. Recover read and extraction failures, but never an interruption.
  return Effect.tryPromise({
    try: () => context.session.contextMessages!(),
    catch: () => ({ _tag: 'ConversationUnavailable' as const }),
  }).pipe(
    Effect.flatMap((messages) =>
      Effect.try({
        try: () => recentConversation(messages),
        catch: () => ({ _tag: 'ConversationUnavailable' as const }),
      }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
}

const providerSpan = Effect.withSpan('po_web_search.provider', {}, { captureStackTrace: false });

function sources(results: readonly Record<string, unknown>[] | undefined): WebRunSource[] {
  const safe: WebRunSource[] = [];
  for (const result of results ?? []) {
    if (safe.length === MAX_SOURCES) break;
    if (typeof result.url !== 'string' || result.url.length > MAX_URL || !URL.canParse(result.url)) continue;
    const url = new URL(result.url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    const title = typeof result.title === 'string' ? result.title.trim().slice(0, WEB_SOURCE_TITLE_SAFETY_CHARS) : '';
    safe.push(title ? { url: url.href, title } : { url: url.href });
  }
  return safe;
}

export type WebSearchEffectRunner = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => Promise<A>;

/** One search against the session web search service, shared by the `web_run` tool and the `web` code-mode namespace. */
export function runWebSearch(
  context: PoHeadlessExecutionContext,
  params: WebRunParams,
  signal?: AbortSignal,
  webSearch?: () => PoWebSearchService | undefined,
  runEffect?: WebSearchEffectRunner,
  privacy: 'session' | 'commands-only' = 'session',
): Promise<{ text: string; details: WebRunDetails }> {
  signal?.throwIfAborted();
  if (!runEffect) throw unavailable();
  return runEffect(
    Effect.gen(function* () {
      const service = webSearch?.();
      if (!service) return yield* Effect.fail(unavailable());
      if (!(yield* providerSpan(service.available))) {
        return yield* Effect.fail(
          new PoFeatureAuthError({
            message: WEB_SEARCH_LOGIN_MESSAGE,
            authFailure: {
              kind: 'sign_in_required',
              providerId: 'openai-codex',
            },
          }),
        );
      }
      const access = yield* accessMode(context.environment);
      const conversation = privacy === 'session' ? yield* conversationFor(context) : undefined;
      const result = yield* providerSpan(
        service.search({
          commands: params,
          access,
          ...(conversation ? { conversation } : {}),
        }),
      );
      return {
        text: result.output,
        details: { access, sharedConversation: conversation !== undefined, sources: sources(result.results) },
      };
    }),
    signal,
  );
}

function unavailable() {
  return new PoFeatureAuthError({
    message: 'Web search is not available on this host.',
    authFailure: {
      kind: 'capability_unavailable',
      providerId: 'openai-codex',
    },
  });
}

export function createWebRunTool(
  webSearch?: () => PoWebSearchService | undefined,
  runEffect?: WebSearchEffectRunner,
): PoHeadlessTool<typeof WebRunParamsSchema> {
  return {
    name: WEB_RUN_NAME,
    label: WEB_RUN_NAME,
    description: WEB_RUN_DESCRIPTION,
    parameters: WebRunParamsSchema,
    executionMode: 'parallel',
    async execute(_toolCallId, params, signal, _onUpdate, context) {
      try {
        const { text, details } = await runWebSearch(context, params, signal, webSearch, runEffect);
        const trimmed = forModel(context)
          ? trimToolText({ text, maxChars: WEB_RUN_MODEL_MAX_CHARS, retain: 'head' })
          : undefined;
        return {
          content: [{ type: 'text', text: trimmed ? trimmed.text : text }],
          details: trimmed?.truncated ? { ...details, truncated: true } : details,
        };
      } catch (error) {
        signal?.throwIfAborted();
        if (isPoFeatureAuthError(error)) {
          return {
            content: [{ type: 'text', text: error.message }],
            details: { authFailure: error.authFailure } satisfies WebRunDetails,
            isError: true,
          };
        }
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    },
  };
}
