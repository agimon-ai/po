import { CODEX_PROVIDER_ID, type ProviderCapabilityRequest, type PoFeatureScopeStatus } from '@agimon-ai/po-provider';

import type { PoOAuthRedirect } from '../../schemas/packageApi';
import type {
  AuthMethodType,
  AuthRuntime,
  AuthRuntimeProvider,
  LoginFlowSnapshot,
  ProviderAuthMethod,
  ProviderAuthSummary,
} from '../../types/server/auth';
import { createLoginFlow, type LoginFlow } from '../loginFlow';
interface SettingsModel {
  readonly input?: readonly ('text' | 'image')[];
  value: string;
  label: string;
  group: string;
}

/** Matches the timeout Pi's own /logout gives the credential store. */
const LOGOUT_TIMEOUT_MS = 15_000;

export type StartLoginOutcome =
  | { ok: true; flow: LoginFlowSnapshot }
  | { ok: false; code: 'unknown_provider' | 'unsupported_method'; error: string };

export type LogoutOutcome = { ok: true } | { ok: false; code: 'unknown_provider' | 'runtime'; error: string };

export type AnswerOutcome = 'answered' | 'unknown_flow' | 'not_waiting';

/** Provider credentials as the settings page sees them, backed by one Pi runtime. */
export interface ProviderAuth {
  /** Every provider Pi knows, with its current auth state; re-read from disk each call. */
  listProviders(): Promise<ProviderAuthSummary[]>;
  /**
   * Starts a login. `remote` means the browser driving it is on another
   * machine, which decides whether a redirect-free method is chosen for the
   * user; it comes from the accepted socket, never from the request body.
   */
  startLogin(providerId: string, type: AuthMethodType, remote?: boolean): Promise<StartLoginOutcome>;
  getLogin(flowId: string): LoginFlowSnapshot | undefined;
  answerLogin(flowId: string, promptId: string, value: string): AnswerOutcome;
  /** Cancels the flow and returns how it stands, or undefined for an unknown flow. */
  cancelLogin(flowId: string): LoginFlowSnapshot | undefined;
  logout(providerId: string): Promise<LogoutOutcome>;
  /**
   * Every model the machine can actually use, grouped by provider. Read from
   * the same runtime the providers page uses, so the settings model pickers
   * work with no session running.
   */
  listModels(): Promise<readonly SettingsModel[]>;
  /** Abandons every running flow; the hub is shutting down. */
  close(): void;
}

export interface ProviderAuthOptions {
  oauthRedirect?: () => PoOAuthRedirect | undefined;
  runtime: () => Promise<AuthRuntime>;
  onNotice?: (message: string) => void;
  onChange?: () => void;
  /** Optional lifecycle hook invoked after a provider credential is signed out. */
  onLogout?: (providerId: string) => Promise<void> | void;
  poFeatureRequests?: () => readonly ProviderCapabilityRequest[];
  /** Optional Po feature scope status reader for the `openai-codex` row. */
  poFeatureStatus?: (runtime: AuthRuntime) => Promise<PoFeatureScopeStatus | undefined>;
}

// OpenRouter accepts state inside callback_url. Keep Pi's verifier, exchange, loopback
// listener and paste prompt; only the matching manual prompt may receive the code.
async function loginWithOpenRouterRedirect(runtime: AuthRuntime, flow: LoginFlow, redirect: PoOAuthRedirect) {
  const { interaction, providerId } = flow;
  const state = crypto.randomUUID();
  const target = new URL(redirect.redirectUri);
  target.searchParams.set('state', state);
  const timeoutMs = 5 * 60_000;
  try {
    await redirect.reserve(state, timeoutMs);
  } catch {
    // A busy or closing listener must not prevent manual sign-in.
    interaction.signal.throwIfAborted();
    return runtime.login(providerId, 'oauth', interaction);
  }
  const cancel = () => redirect.cancel(state);
  if (interaction.signal.aborted) {
    cancel();
    interaction.signal.throwIfAborted();
  }
  interaction.signal.addEventListener('abort', cancel, { once: true });
  try {
    interaction.signal.throwIfAborted();
    // Timeout or provider denial leaves the original manual prompt available.
    const result = redirect.wait(state, timeoutMs).catch(() => undefined);
    let loopback: string | undefined;
    return await runtime.login(providerId, 'oauth', {
      ...interaction,
      notify(event) {
        if (event.type === 'auth_url' && URL.canParse(event.url)) {
          const url = new URL(event.url);
          const original = url.searchParams.get('callback_url');
          if (
            url.origin === 'https://openrouter.ai' &&
            url.pathname === '/auth' &&
            original &&
            /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/oauth\/callback\/[\w-]+$/.test(original) &&
            url.searchParams.get('code_challenge_method') === 'S256' &&
            url.searchParams.get('code_challenge')
          ) {
            loopback = original;
            url.searchParams.set('callback_url', target.href);
            return interaction.notify({ ...event, url: url.href });
          }
        }
        interaction.notify(event);
      },
      prompt(prompt) {
        const answer = interaction.prompt(prompt);
        if (loopback && prompt.type === 'manual_code' && prompt.placeholder === loopback) {
          loopback = undefined;
          const id = flow.snapshot().prompt?.id;
          void result.then((value) => {
            if (id && value?.state === state && value.code) flow.answer(id, value.code);
          });
        }
        return answer;
      },
    });
  } finally {
    interaction.signal.removeEventListener('abort', cancel);
    if (!interaction.signal.aborted) cancel();
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The methods a page can start, in the order the TUI's selector lists them. */
function methodsOf(provider: AuthRuntimeProvider): ProviderAuthMethod[] {
  const methods: ProviderAuthMethod[] = [];
  const { oauth, apiKey } = provider.auth;
  if (oauth) methods.push({ type: 'oauth', label: oauth.loginLabel ?? oauth.name });
  if (apiKey?.login) methods.push({ type: 'api_key', label: apiKey.name });
  return methods;
}

function groupRequests(requests: readonly ProviderCapabilityRequest[]) {
  const groups = new Map<string, { capability: string; scopes: string[]; pluginIds: Set<string> }>();
  for (const { providerId, capability, scopes, pluginId } of requests) {
    if (providerId !== CODEX_PROVIDER_ID) continue;
    const sorted = [...new Set(scopes)].sort();
    const key = JSON.stringify([capability, sorted]);
    const group = groups.get(key) ?? { capability, scopes: sorted, pluginIds: new Set<string>() };
    group.pluginIds.add(pluginId);
    groups.set(key, group);
  }
  return [...groups.keys()].sort().map((key) => {
    const { capability, scopes, pluginIds } = groups.get(key)!;
    return { capability, scopes, pluginIds: [...pluginIds].sort() };
  });
}

/** Mirrors the status the TUI's login selector shows beside each provider. */
function summarize(
  runtime: AuthRuntime,
  provider: AuthRuntimeProvider,
  features?: ProviderAuthSummary['poFeatures'],
): ProviderAuthSummary {
  const summary: ProviderAuthSummary = { id: provider.id, name: provider.name, methods: methodsOf(provider) };
  if (provider.id === CODEX_PROVIDER_ID && features !== undefined) summary.poFeatures = features;
  const status = runtime.getProviderAuthStatus(provider.id);
  if (status.configured) {
    summary.authenticated = {
      type: runtime.isUsingOAuth(provider.id) ? 'oauth' : 'api_key',
      source: status.source === 'stored' ? 'stored' : (status.label ?? status.source),
    };
  }
  return summary;
}

export function createProviderAuth(options: ProviderAuthOptions): ProviderAuth {
  const notice = options.onNotice ?? ((): void => {});
  const load = options.runtime;
  const flows = new Map<string, LoginFlow>();
  let loading: Promise<AuthRuntime> | undefined;

  // A failed load is forgotten so the next request tries again rather than
  // pinning the page on a startup error.
  const runtime = (): Promise<AuthRuntime> => {
    loading ??= load().catch((error: unknown) => {
      loading = undefined;
      throw error instanceof Error ? error : new Error(describe(error), { cause: error });
    });
    return loading;
  };

  const findProvider = (current: AuthRuntime, providerId: string): AuthRuntimeProvider | undefined =>
    current.getProviders().find((provider) => provider.id === providerId);

  const runningFor = (providerId: string): LoginFlow | undefined =>
    [...flows.values()].find((flow) => flow.providerId === providerId && flow.snapshot().status === 'running');

  // Another client may have stored a credential since the last look (a TUI
  // /login, a hand-edited auth.json), and a provider registered by a Pi
  // extension after the runtime was created is missing from the cached auth
  // state until a refresh. The stale snapshot still lists on a failed refresh,
  // which the notice explains.
  const refreshed = async (): Promise<AuthRuntime> => {
    const current = await runtime();
    try {
      await current.refresh({ allowNetwork: false });
    } catch (error) {
      notice(`provider auth refresh failed: ${describe(error)}`);
    }
    return current;
  };

  return {
    async listProviders() {
      const current = await refreshed();
      // Snapshot attribution before the status reader starts its asynchronous credential read.
      const requests = options.poFeatureRequests && groupRequests(options.poFeatureRequests());
      const status = await options.poFeatureStatus?.(current);
      const features = status && { status, ...(requests ? { requests } : {}) };
      return current
        .getProviders()
        .map((provider) => summarize(current, provider, features))
        .sort((left, right) => left.name.localeCompare(right.name));
    },

    async startLogin(providerId, type, remote) {
      const current = await runtime();
      const provider = findProvider(current, providerId);
      if (!provider) return { ok: false, code: 'unknown_provider', error: `Unknown provider: ${providerId}` };
      if (!methodsOf(provider).some((method) => method.type === type)) {
        return { ok: false, code: 'unsupported_method', error: `${provider.name} has no ${type} login.` };
      }
      // Finished flows live until the next start: long enough for the page to
      // read how they ended, short enough that the map never grows.
      for (const [id, flow] of flows) if (flow.snapshot().status !== 'running') flows.delete(id);
      // A running sign-in never ends by itself, so one left behind by a closed tab would block every retry.
      // The newest start is what the person wants; the old flow reads as cancelled until the next start.
      runningFor(providerId)?.cancel();

      const flow = createLoginFlow({
        id: crypto.randomUUID(),
        providerId,
        providerName: provider.name,
        type,
        ...(options.onChange ? { onChange: options.onChange } : {}),
        ...(remote === true ? { remote: true } : {}),
      });
      flows.set(flow.id, flow);
      options.onChange?.();
      const redirect =
        remote && type === 'oauth' && providerId === 'openrouter' ? options.oauthRedirect?.() : undefined;
      const login = redirect
        ? loginWithOpenRouterRedirect(current, flow, redirect)
        : current.login(providerId, type, flow.interaction);
      login.then(
        () => {
          flow.settle({ ok: true });
          notice(`signed in to ${provider.name} (${type})`);
        },
        (error: unknown) => {
          flow.settle({ ok: false, error: describe(error) });
        },
      );
      return { ok: true, flow: flow.snapshot() };
    },

    getLogin(flowId) {
      return flows.get(flowId)?.snapshot();
    },

    answerLogin(flowId, promptId, value) {
      const flow = flows.get(flowId);
      if (!flow) return 'unknown_flow';
      return flow.answer(promptId, value) ? 'answered' : 'not_waiting';
    },

    cancelLogin(flowId) {
      const flow = flows.get(flowId);
      if (!flow) return undefined;
      flow.cancel();
      return flow.snapshot();
    },

    async logout(providerId) {
      const current = await runtime();
      const provider = findProvider(current, providerId);
      if (!provider) return { ok: false, code: 'unknown_provider', error: `Unknown provider: ${providerId}` };
      try {
        await current.logout(providerId, { signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS) });
      } catch (error) {
        return { ok: false, code: 'runtime', error: describe(error) };
      }
      if (options.onLogout) {
        try {
          await options.onLogout(providerId);
        } catch (error) {
          // Cleanup may include provider responses or credential paths. Only report known categories.
          const reason =
            error instanceof Error && error.name === 'AbortError'
              ? 'cancelled'
              : error instanceof Error && error.name === 'TimeoutError'
                ? 'timeout'
                : error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM')
                  ? 'permission denied'
                  : 'unexpected error';
          notice(`signed out of ${provider.name}, but post-sign-out cleanup could not finish (${reason})`);
        }
      }
      options.onChange?.();
      notice(`signed out of ${provider.name}`);
      return { ok: true };
    },

    async listModels() {
      const current = await refreshed();
      const providers = new Map(current.getProviders().map((provider) => [provider.id, provider.name]));
      return current
        .getAvailableSnapshot()
        .filter((model) => current.hasConfiguredAuth(model.provider))
        .map((model) => ({
          value: `${model.provider}/${model.id}`,
          label: model.id,
          ...(model.input && { input: [...model.input] }),
          group: providers.get(model.provider) ?? model.provider,
        }));
    },

    close() {
      for (const flow of flows.values()) flow.cancel();
      flows.clear();
    },
  };
}
