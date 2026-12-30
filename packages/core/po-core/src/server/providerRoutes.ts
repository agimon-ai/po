import {
  isPoModelTier,
  PO_MODEL_TIER_MAX_MODELS,
  PO_MODEL_TIER_NAMES,
  type PoModelTiers,
  type PoThinkingLevel,
  type ProviderCapabilityRequest,
  type PoFeatureScopeStatus,
} from '@agimon-ai/po-provider';

import type { ModelHealth } from '../schemas/modelTiers';
import type { PoApiHandler, PoOAuthRedirect } from '../schemas/packageApi';
import { poApiCallerFrom } from '../schemas/packageApiCaller';
import { createProviderAuth } from '../services/providerAuth';
import type {
  AuthRuntime,
  DefaultModelStore,
  DefaultTierStore,
  DefaultThinkingStore,
  LoginFlowSnapshot,
  ModelTiersStore,
  PinnedModelsStore,
} from '../types/server/auth';

const THINKING_LEVELS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Every tier present, lists copied, so two snapshots compare by value. */
export function normalizeModelTiers(tiers: PoModelTiers | undefined): Required<PoModelTiers> {
  const result = {} as Record<(typeof PO_MODEL_TIER_NAMES)[number], { models: string[]; thinking?: PoThinkingLevel }>;
  for (const tier of PO_MODEL_TIER_NAMES) {
    const entry = tiers?.[tier];
    result[tier] = {
      models: [...(entry?.models ?? [])],
      ...(entry?.thinking === undefined ? {} : { thinking: entry.thinking }),
    };
  }
  return result;
}

const sameTiers = (left: PoModelTiers, right: PoModelTiers): boolean =>
  JSON.stringify(normalizeModelTiers(left)) === JSON.stringify(normalizeModelTiers(right));

/** The base `provider/id` of a tier entry, without a known `:level` suffix. */
function tierEntryBase(model: string): string {
  const colon = model.lastIndexOf(':');
  return colon > 0 && THINKING_LEVELS.has(model.slice(colon + 1)) ? model.slice(0, colon) : model;
}

/** Parse a PUT tier body, or the reason it is invalid. */
function parseModelTiers(value: unknown): PoModelTiers | string {
  if (!record(value)) return 'Send tiers as an object keyed by fast, standard and strong.';
  const unknown = Object.keys(value).filter((key) => !(PO_MODEL_TIER_NAMES as readonly string[]).includes(key));
  if (unknown.length > 0) return `Unknown tiers: ${unknown.join(', ')}.`;
  const tiers: Record<string, { models: string[]; thinking?: PoThinkingLevel }> = {};
  for (const tier of PO_MODEL_TIER_NAMES) {
    const entry = value[tier];
    if (entry === undefined || entry === null) continue;
    if (!record(entry) || !Array.isArray(entry.models) || !entry.models.every((model) => typeof model === 'string'))
      return `Send ${tier}.models as a list of provider/id refs.`;
    const models = entry.models as string[];
    if (models.length > PO_MODEL_TIER_MAX_MODELS) return `A tier lists at most ${PO_MODEL_TIER_MAX_MODELS} models.`;
    if (new Set(models).size !== models.length) return `${tier} lists a model twice.`;
    if (models.some((model) => !/^[^/\s]+\/\S+$/u.test(tierEntryBase(model))))
      return `Send ${tier}.models as provider/id refs.`;
    const thinking = entry.thinking;
    if (thinking !== undefined && thinking !== null && (typeof thinking !== 'string' || !THINKING_LEVELS.has(thinking)))
      return `Choose a thinking level: ${[...THINKING_LEVELS].join(', ')}.`;
    tiers[tier] = { models, ...(typeof thinking === 'string' ? { thinking: thinking as PoThinkingLevel } : {}) };
  }
  return tiers;
}

export interface ProviderRoutesOptions {
  /** The runtime holding this target's credentials: Pi's auth.json on Node, the org owner when hosted. */
  readonly runtime: () => Promise<AuthRuntime>;
  readonly onChange?: () => void;
  readonly onLogout?: (providerId: string) => Promise<void> | void;
  readonly poFeatureRequests?: () => readonly ProviderCapabilityRequest[];
  readonly poFeatureStatus?: (runtime: AuthRuntime) => Promise<PoFeatureScopeStatus | undefined>;
  readonly onNotice: (message: string) => void;
  /** Every browser driving a login is on another machine (hosted Po), so redirect-free methods win. */
  readonly remote?: boolean;
  readonly oauthRedirect?: () => PoOAuthRedirect | undefined;
  /** Admitted by an HTTP-only host that cannot push provider revisions to its browser. */
  readonly pollIntervalMs?: number;
  /** Where `/default-model` reads and writes; the route is absent without it. */
  readonly defaultModel?: () => Promise<DefaultModelStore>;
  /** Where `/pinned-models` reads and writes; the route is absent without it. */
  readonly pinnedModels?: () => Promise<PinnedModelsStore>;
  /** Where `/default-thinking` reads and writes; the route is absent without it. */
  readonly defaultThinking?: () => Promise<DefaultThinkingStore>;
  /** Where `/model-tiers` reads and writes; the route is absent without it. */
  readonly modelTiers?: () => Promise<ModelTiersStore>;
  /** Where `/default-tier` reads and writes the tier new sessions start on; the route is absent without it. */
  readonly defaultTier?: () => Promise<DefaultTierStore>;
  /** The host's model failure memory behind `/model-health`; the route is absent without it. */
  readonly modelHealth?: () => Pick<ModelHealth, 'snapshot' | 'clear'> | undefined;
}

/** The providers settings routes, `/providers`, `/models`, `/default-model` and `/logins`, over any credential runtime. */
export function createProviderRoutes(options: ProviderRoutesOptions): PoApiHandler {
  const auth = createProviderAuth({
    ...(options.onChange ? { onChange: options.onChange } : {}),
    ...(options.onLogout ? { onLogout: options.onLogout } : {}),
    ...(options.poFeatureRequests ? { poFeatureRequests: options.poFeatureRequests } : {}),
    ...(options.poFeatureStatus ? { poFeatureStatus: options.poFeatureStatus } : {}),
    onNotice: options.onNotice,
    runtime: options.runtime,
    ...(options.oauthRedirect ? { oauthRedirect: options.oauthRedirect } : {}),
  });
  let closed = false;
  const loginResponse = (flow: LoginFlowSnapshot | undefined, status = 200): Response =>
    Response.json(
      {
        flow: flow && options.pollIntervalMs !== undefined ? { ...flow, pollIntervalMs: options.pollIntervalMs } : flow,
      },
      { status },
    );
  return {
    async fetch(request) {
      if (closed) return Response.json({ error: 'Provider mount is closed.' }, { status: 503 });
      const url = new URL(request.url);
      try {
        if (url.pathname === '/providers' && request.method === 'GET')
          return Response.json({ providers: await auth.listProviders() });
        if (url.pathname === '/models' && request.method === 'GET')
          return Response.json({ models: await auth.listModels() });
        if (url.pathname === '/default-model' && options.defaultModel) {
          const store = await options.defaultModel();
          if (request.method === 'GET') return Response.json({ model: (await store.read()) ?? null });
          if (request.method === 'PUT') {
            const body: unknown = await request.json();
            const rawModel = record(body) ? body.model : undefined;
            if (rawModel === null) {
              await store.write(undefined);
              options.onChange?.();
              return Response.json({ model: (await store.read()) ?? null });
            }
            const model = typeof rawModel === 'string' ? rawModel : undefined;
            // Only a model a connected provider offers right now, so a typo cannot strand new sessions.
            if (model === undefined || !(await auth.listModels()).some((entry) => entry.value === model))
              return Response.json({ error: 'Choose a model from a connected provider.' }, { status: 400 });
            await store.write(model);
            options.onChange?.();
            return Response.json({ model });
          }
        }
        if (url.pathname === '/pinned-models' && options.pinnedModels) {
          const store = await options.pinnedModels();
          if (request.method === 'GET') return Response.json({ models: await store.read() });
          if (request.method === 'PUT') {
            const body: unknown = await request.json();
            const models =
              record(body) && Array.isArray(body.models) && body.models.every((entry) => typeof entry === 'string')
                ? [...new Set(body.models as string[])]
                : undefined;
            if (models === undefined)
              return Response.json({ error: 'Send models as a list of provider/id refs.' }, { status: 400 });
            // A connected model, or one already pinned: a disconnected provider's pins survive unrelated edits.
            const known = new Set([...(await auth.listModels()).map((entry) => entry.value), ...(await store.read())]);
            const unknown = models.filter((model) => !known.has(model));
            if (unknown.length > 0)
              return Response.json(
                { error: `Choose models from a connected provider: ${unknown.join(', ')}.` },
                { status: 400 },
              );
            await store.write(models);
            options.onChange?.();
            return Response.json({ models });
          }
        }
        if (url.pathname === '/default-thinking' && options.defaultThinking) {
          const store = await options.defaultThinking();
          if (request.method === 'GET') return Response.json({ thinking: (await store.read()) ?? null });
          if (request.method === 'PUT') {
            const body: unknown = await request.json();
            // null clears it, so each model starts at its own default.
            const thinking = record(body) ? body.thinking : undefined;
            if (thinking !== null && (typeof thinking !== 'string' || !THINKING_LEVELS.has(thinking)))
              return Response.json(
                { error: `Choose a thinking level: ${[...THINKING_LEVELS].join(', ')}.` },
                { status: 400 },
              );
            await store.write(thinking ?? undefined);
            options.onChange?.();
            return Response.json({ thinking });
          }
        }
        if (url.pathname === '/model-tiers' && options.modelTiers) {
          const store = await options.modelTiers();
          if (request.method === 'GET') return Response.json({ tiers: normalizeModelTiers(await store.read()) });
          if (request.method === 'PUT') {
            // Host-wide background models: local callers, or a remote owner who passed step-up, as wake settings.
            const caller = poApiCallerFrom(request.headers);
            if (
              !caller ||
              caller.via ||
              caller.accountRelay ||
              (caller.locality === 'remote' && (caller.access !== 'owner' || caller.stepUp !== 'verified'))
            )
              return Response.json({ error: 'Host owner required.' }, { status: 403 });
            const body: unknown = await request.json();
            const tiers = parseModelTiers(record(body) ? body.tiers : undefined);
            if (typeof tiers === 'string') return Response.json({ error: tiers }, { status: 400 });
            const expected = parseModelTiers(record(body) ? body.expected : undefined);
            if (typeof expected === 'string')
              return Response.json({ error: 'Send expected as the tiers you last read.' }, { status: 400 });
            const current = await store.read();
            if (!sameTiers(current, expected))
              return Response.json(
                { error: 'Model tiers changed. Reload and try again.', tiers: normalizeModelTiers(current) },
                { status: 409 },
              );
            // A connected model, or one already in a tier: a disconnected provider's entries survive unrelated edits.
            const known = new Set([
              ...(await auth.listModels()).map((entry) => entry.value),
              ...PO_MODEL_TIER_NAMES.flatMap((tier) => (current[tier]?.models ?? []).map(tierEntryBase)),
            ]);
            const unknownModels = PO_MODEL_TIER_NAMES.flatMap((tier) => tiers[tier]?.models ?? []).filter(
              (model) => !known.has(tierEntryBase(model)),
            );
            if (unknownModels.length > 0)
              return Response.json(
                { error: `Choose models from a connected provider: ${unknownModels.join(', ')}.` },
                { status: 400 },
              );
            await store.write(tiers);
            options.onChange?.();
            return Response.json({ tiers: normalizeModelTiers(await store.read()) });
          }
        }
        if (url.pathname === '/default-tier' && options.defaultTier) {
          const store = await options.defaultTier();
          if (request.method === 'GET') return Response.json({ tier: (await store.read()) ?? null });
          if (request.method === 'PUT') {
            const body: unknown = await request.json();
            // null clears it, so new sessions start on the default model again.
            const tier = record(body) ? body.tier : undefined;
            if (tier !== null && !isPoModelTier(tier))
              return Response.json(
                { error: `Choose a tier: ${PO_MODEL_TIER_NAMES.join(', ')}, or null to clear.` },
                { status: 400 },
              );
            if (tier !== null && options.modelTiers) {
              const tiers = await (await options.modelTiers()).read();
              if ((tiers[tier]?.models.length ?? 0) === 0)
                return Response.json({ error: `The ${tier} tier lists no models yet.` }, { status: 400 });
            }
            await store.write(tier ?? undefined);
            options.onChange?.();
            return Response.json({ tier });
          }
        }
        if (url.pathname === '/model-health' && options.modelHealth) {
          const health = options.modelHealth();
          if (request.method === 'GET') return Response.json(health?.snapshot() ?? { now: Date.now(), entries: [] });
          if (request.method === 'DELETE') {
            // "Try again now" forgets a failure host-wide, so it follows the same owner rule as tier writes.
            const caller = poApiCallerFrom(request.headers);
            if (
              !caller ||
              caller.via ||
              caller.accountRelay ||
              (caller.locality === 'remote' && (caller.access !== 'owner' || caller.stepUp !== 'verified'))
            )
              return Response.json({ error: 'Host owner required.' }, { status: 403 });
            const model = url.searchParams.get('model') ?? undefined;
            health?.clear(model);
            return Response.json(health?.snapshot() ?? { now: Date.now(), entries: [] });
          }
        }
        const provider = /^\/providers\/([^/]+)$/u.exec(url.pathname);
        if (provider && request.method === 'DELETE') {
          const result = await auth.logout(decodeURIComponent(provider[1]));
          return result.ok
            ? Response.json({ ok: true })
            : Response.json({ error: result.error }, { status: result.code === 'unknown_provider' ? 404 : 502 });
        }
        if (url.pathname === '/logins' && request.method === 'POST') {
          const body: unknown = await request.json();
          if (
            !record(body) ||
            typeof body.providerId !== 'string' ||
            (body.type !== 'oauth' && body.type !== 'api_key')
          )
            return Response.json({ error: 'A provider and supported login method are required.' }, { status: 400 });
          const remote = poApiCallerFrom(request.headers)?.locality === 'remote' ? true : options.remote;
          const result = await auth.startLogin(body.providerId, body.type, remote);
          return result.ok
            ? loginResponse(result.flow, 201)
            : Response.json({ error: result.error }, { status: result.code === 'unknown_provider' ? 404 : 400 });
        }
        const flow = /^\/logins\/([^/]+)(\/answer)?$/u.exec(url.pathname);
        if (flow) {
          const id = decodeURIComponent(flow[1]);
          if (!auth.getLogin(id)) return Response.json({ error: 'Login flow not found.' }, { status: 404 });
          if (flow[2] && request.method === 'POST') {
            const body: unknown = await request.json();
            if (!record(body) || typeof body.promptId !== 'string' || typeof body.value !== 'string')
              return Response.json({ error: 'A prompt ID and answer are required.' }, { status: 400 });
            const answer = auth.answerLogin(id, body.promptId, body.value);
            return answer === 'answered'
              ? loginResponse(auth.getLogin(id))
              : Response.json({ error: 'Login is no longer waiting for this answer.' }, { status: 409 });
          }
          if (!flow[2] && request.method === 'GET') return loginResponse(auth.getLogin(id));
          if (!flow[2] && request.method === 'DELETE') return loginResponse(auth.cancelLogin(id));
        }
        return Response.json({ error: 'Provider route not found.' }, { status: 404 });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: error instanceof SyntaxError ? 400 : 502 },
        );
      }
    },
    close() {
      closed = true;
      auth.close();
    },
  };
}
