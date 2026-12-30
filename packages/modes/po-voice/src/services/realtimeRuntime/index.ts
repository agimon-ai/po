import { PO_HOST_CONFIG_CONTRACT, type PoConfig } from '@agimon-ai/po-config';
import { CHATGPT_SIGN_IN_HINT, createCodexAuthReader } from '@agimon-ai/po-core/chatgptAuth';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';

import type { RealtimeAuth, RealtimeCredentials, RealtimeProvider } from '../../types/realtime';
import { createCodexRealtimeProvider } from '../codexRealtime';
import { createOpenAiRealtimeProvider, type OpenAiOptions } from './openai';
import { createScreenPlanner } from './planner';
import { describeFrame } from './vision';

export type { ScreenAction, ScreenPlanner, ScreenStep } from '../../types/realtime';

const LOGIN_MESSAGE = `Voice needs a ChatGPT sign-in. ${CHATGPT_SIGN_IN_HINT}`;

export function voiceHostSettings(scope: Pick<PoServerScopeService, 'resolve'>) {
  return async (): Promise<PoConfig> => {
    const source = scope.resolve(PO_HOST_CONFIG_CONTRACT);
    if (!source) throw new Error('Voice requires injected host configuration.');
    return (await source.read()).settings;
  };
}

export interface RealtimeRuntime {
  readonly auth: RealtimeAuth;
  readonly provider: RealtimeProvider;
  readiness(signal: AbortSignal): Promise<boolean>;
  /** Whether the shared ChatGPT sign-in exists, read from disk without a network call. */
  signedIn(signal?: AbortSignal): Promise<boolean>;
}

export interface RealtimeRuntimeOptions {
  path: Pick<Path.Path, 'join' | 'resolve'>;
  /** Server-admitted environment, used to find Pi's agent directory. */
  environment?: Readonly<Record<string, string | undefined>> | undefined;
  homeDirectory?: string | undefined;
  fileSystem: FileSystem;
  hostSettings: () => Promise<PoConfig>;
  fetch?: typeof globalThis.fetch;
  realtimeDeadlineMs?: number;
  timingSafeEqual?: Parameters<typeof createCodexAuthReader>[0]['timingSafeEqual'];
  /** Host-only qualification and billing gates. Absent until paid provider qualification passes. */
  hybrid?: { qualified: boolean; localLoopback: NonNullable<RealtimeProvider['localLoopback']> };
  openai?: { qualified: boolean; consent: OpenAiOptions['consent']; socket: OpenAiOptions['socket'] };
}

/** Composes the host-only realtime provider over Po's shared ChatGPT sign-in, without reading credentials yet. */
export function createRealtimeRuntime(options: RealtimeRuntimeOptions): RealtimeRuntime {
  const reader = createCodexAuthReader({
    path: options.path,
    ...(options.environment ? { environment: options.environment } : {}),
    homeDirectory: options.homeDirectory ?? options.environment?.HOME ?? '',
    fileSystem: options.fileSystem,
    ...(options.timingSafeEqual ? { timingSafeEqual: options.timingSafeEqual } : {}),
  });
  const credentials = async (signal: AbortSignal): Promise<RealtimeCredentials> => {
    const { token, accountId } = await reader.credentials(LOGIN_MESSAGE, signal);
    return { accessToken: token, accountId };
  };
  // ponytail: Pi refreshes only expired tokens and has no public forced refresh, so a 401 retry
  // re-reads the shared store (catching a refresh made elsewhere). Add a forced refresh if Pi exposes one.
  const auth: RealtimeAuth = { credentials, refresh: credentials };
  const fetch = options.fetch ?? ((input, init) => FetchHttpClient.Fetch.defaultValue()(input, init));
  const codex: RealtimeProvider = {
    protocol: 'quicksilver',
    controlTransport: 'client-relay',
    ...createCodexRealtimeProvider({
      auth,
      fetch,
      ...(options.realtimeDeadlineMs === undefined ? {} : { deadlineMs: options.realtimeDeadlineMs }),
      session: async () => (await options.hostSettings()).voice?.live ?? {},
    }),
  };
  const select = async (signal: AbortSignal): Promise<RealtimeProvider> => {
    signal.throwIfAborted();
    const live = (await options.hostSettings()).voice?.live;
    signal.throwIfAborted();
    const gate = options.openai;
    if (!live?.provider || live.provider === 'codex-hybrid') {
      const hybrid = options.hybrid;
      if (!hybrid?.qualified || live?.screenPlanner !== true) return codex;
      const model = live?.visionModel ?? 'gpt-6.1-terra';
      return {
        ...codex,
        desktop: { provider: 'codex-hybrid', model, billingSource: 'chatgpt-oauth' },
        localLoopback: (binding) => (hybrid.qualified ? hybrid.localLoopback(binding) : undefined),
        planScreen: createScreenPlanner(auth, fetch, model, async () => {
          const current = (await options.hostSettings()).voice?.live;
          return (
            hybrid.qualified &&
            current?.screenPlanner === true &&
            (current.provider ?? 'codex-hybrid') === 'codex-hybrid' &&
            (current.visionModel ?? 'gpt-6.1-terra') === model
          );
        }),
        describeFrame: (jpeg, abort, current) => describeFrame(auth, fetch, model, jpeg, abort, current),
      };
    }
    // Auto fallback is audio only. Explicit paid selection must not switch providers.
    if (!gate?.qualified) {
      if (live.provider === 'auto') return codex;
      throw new Error('OpenAI Live is not qualified.');
    }
    const apiKey = await openAiKey(options, signal);
    signal.throwIfAborted();
    if (!apiKey || !gate.consent()) {
      if (live.provider === 'auto') return codex;
      throw new Error('Live requires an OpenAI API key and host billing consent.');
    }
    return createOpenAiRealtimeProvider({
      apiKey,
      fetch,
      model: live.realtimeModel ?? 'gpt-realtime-2.1',
      socket: gate.socket,
      consent: gate.consent,
    });
  };
  return {
    auth,
    signedIn: (signal) => reader.signedIn(signal),
    async readiness(signal) {
      const provider = await select(signal);
      const ready = provider.protocol === 'openai-realtime' || (await reader.signedIn(signal));
      signal.throwIfAborted();
      return ready;
    },
    provider: { ...codex, select: () => select(new AbortController().signal) },
  };
}

async function openAiKey(options: RealtimeRuntimeOptions, signal: AbortSignal): Promise<string | undefined> {
  const env = options.environment ?? {};
  if (env.OPENAI_API_KEY?.trim()) return env.OPENAI_API_KEY.trim();
  if (!options.homeDirectory && !env.PI_CODING_AGENT_DIR?.startsWith('/')) return undefined;
  const directory = piAgentDirectory(env, options.homeDirectory ?? '', options.path);
  const file = await options.fileSystem.readTextFile(
    directory + '/auth.json',
    withAbortSignal(signal, BACKGROUND_CONTEXT),
  );
  if (!file.ok) return undefined;
  try {
    const entry = (JSON.parse(file.value) as { openai?: { type?: string; key?: string } }).openai;
    if (entry?.type === 'api_key' && typeof entry.key === 'string' && entry.key.startsWith('sk-'))
      return entry.key.trim();
  } catch {
    return undefined;
  }
  return undefined;
}
