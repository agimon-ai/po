import {
  layerFromText,
  readStoryConsent,
  resolveStoryCandidates,
  storyConsentMatches,
  writeStoryConsent,
  type StoryModel,
  type StoryReviewConsent,
  PoConfigConflictError,
  writePoConfigValuesAsync,
  type PoConfigEdit,
  type SavedConfigSource,
} from '@agimon-ai/po-config';
import { isModelTierName, type ModelChoiceTier, type ModelTierService } from '@agimon-ai/po-core/modelTiers';
import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Value } from 'typebox/value';

import { ReviewSettingsPreviewRequestSchema, ReviewSettingsWriteSchema } from '../../schemas/reviewSettings';
import type {
  ReviewSettingsChange,
  ReviewSettingsFeature,
  ReviewSettingsEffective,
  ReviewSettingsPreview,
  ReviewSettingsPreviewRequest,
  ReviewSettingsState,
  ReviewSettingsValues,
  ReviewSettingsWrite,
} from '../../types/reviewSettings';
import type { ReviewSettingsRegistry } from '../reviewSettingsRegistry/type';
import type { ReviewSettingsMount } from './type';

function overlay(
  base: ReviewSettingsEffective,
  values: ReviewSettingsValues,
  scope: 'workspace' | 'host',
): ReviewSettingsEffective {
  return {
    enabled: values.enabled ?? base.enabled,
    models: values.models ?? base.models,
    trigger: values.trigger ?? base.trigger,
    fallbackModels: values.fallbackModels ?? base.fallbackModels,
    origins: {
      trigger: values.trigger === undefined ? base.origins.trigger : scope,
      fallbackModels: values.fallbackModels === undefined ? base.origins.fallbackModels : scope,
      enabled: values.enabled === undefined ? base.origins.enabled : scope,
      models: values.models === undefined ? base.origins.models : scope,
    },
  };
}
function view(
  registry: ReviewSettingsRegistry,
  host: SavedConfigSource,
  workspace: SavedConfigSource | undefined,
  writable: boolean,
): ReviewSettingsState {
  const scope = workspace ? 'workspace' : 'host';
  const target = workspace ?? host;
  return {
    scope,
    writable,
    registryRevision: registry.registryRevision,
    hash: layerFromText(target.path, target.text).hash,
    features: registry
      .snapshot()
      .filter((d) => !workspace || d.supportsWorkspace)
      .map((descriptor) => {
        const defaults: ReviewSettingsEffective = {
          enabled: descriptor.defaultEnabled,
          models: [],
          trigger: descriptor.defaultTrigger,
          fallbackModels: descriptor.fallback ? [] : undefined,
          origins: {
            enabled: 'default',
            models: 'default',
            trigger: descriptor.defaultTrigger ? 'default' : undefined,
            fallbackModels: descriptor.fallback ? 'default' : undefined,
          },
        };
        const inherited = workspace
          ? overlay(defaults, host.settings.review?.features?.[descriptor.id] ?? {}, 'host')
          : defaults;
        const local = target.settings.review?.features?.[descriptor.id] ?? {};
        return { descriptor, local, inherited, effective: writable ? overlay(inherited, local, scope) : inherited };
      }),
  };
}
const fail = (status: number, error: string) => Response.json({ error }, { status });
async function catalog(mount: ReviewSettingsMount): Promise<readonly StoryModel[] | undefined> {
  try {
    const response = await mount.context.requestApi?.({ scope: 'host' }, 'po', new Request('http://localhost/models'));
    if (!response?.ok) return undefined;
    const data = await response.json();
    if (!data || typeof data !== 'object' || !('models' in data) || !Array.isArray(data.models)) return undefined;
    return data.models.filter(
      (item: StoryModel) => typeof item?.value === 'string' && (item.input === undefined || Array.isArray(item.input)),
    );
  } catch {
    return undefined;
  }
}

async function resolveDestinations(
  feature: Pick<Readonly<ReviewSettingsPreviewRequest>, 'models'> & { readonly fallbackModels?: readonly string[] },
  models: readonly StoryModel[],
  tierService: ModelTierService | undefined,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (!tierService) return resolveStoryCandidates(feature, models);
  const tiers = new Set<ModelChoiceTier>();
  for (const entry of [...feature.models, ...(feature.fallbackModels ?? [])]) {
    if (isModelTierName(entry)) tiers.add(entry);
  }
  if (!tiers.size) return resolveStoryCandidates(feature, models);
  const expanded = new Map<ModelChoiceTier, readonly string[]>();
  for (const tier of tiers) {
    const resolved = await tierService.resolve({ consumer: 'po-review', tier, session: 'never', signal });
    expanded.set(
      tier,
      resolved.choices.map((choice) => choice.model),
    );
  }
  return resolveStoryCandidates(feature, models, (tier) => expanded.get(tier) ?? []);
}

async function preview(
  draft: ReviewSettingsPreviewRequest,
  state: ReviewSettingsState,
  hostHash: string,
  models: readonly StoryModel[],
  story: ReviewSettingsFeature,
  tierService: ModelTierService | undefined,
  signal?: AbortSignal,
): Promise<ReviewSettingsPreview> {
  const { enabled, trigger, models: primary, fallbackModels } = draft;
  const normalizedDraft = { enabled, trigger, models: primary, fallbackModels };
  const resolvedDestinations = await resolveDestinations(normalizedDraft, models, tierService, signal);
  const { scope, hash, writable, registryRevision } = state;
  const draftPolicyRevision = sha256(
    JSON.stringify({ scope, hash, hostHash, writable, registryRevision, normalizedDraft, resolvedDestinations }),
  );
  return {
    normalizedDraft,
    resolvedDestinations,
    draftPolicyRevision,
    interactionCoverage: story.interactionCoverage ?? 'unsupported',
  };
}

function confirmedConsent(
  policy: ReviewSettingsPreview,
  output: string,
  confirmedBy: string,
  tierExpanded: boolean,
): StoryReviewConsent | undefined {
  const {
    normalizedDraft: draft,
    resolvedDestinations: [primary, ...fallbacks],
  } = policy;
  // A disconnected saved model remains editable, but cannot receive consent by reconnecting later.
  if (
    !draft.enabled ||
    !primary ||
    draft.fallbackModels.includes(primary) ||
    (!tierExpanded && fallbacks.length !== draft.fallbackModels.length)
  )
    return undefined;
  return {
    consentRevision: policy.draftPolicyRevision,
    configSha256: sha256(output),
    confirmedAt: Date.now(),
    confirmedBy,
    trigger: draft.trigger,
    authorizedPrimary: primary,
    authorizedFallbacks: fallbacks,
    ...(draft.models.length ? {} : { automaticResolvedPrimary: primary }),
  };
}

function normalizeDraft(
  { enabled, trigger, models, fallbackModels }: ReviewSettingsChange,
  { effective, inherited }: ReviewSettingsFeature,
): ReviewSettingsPreviewRequest {
  return {
    enabled: enabled === null ? inherited.enabled : (enabled ?? effective.enabled),
    trigger: (trigger === null ? inherited.trigger : (trigger ?? effective.trigger)) ?? 'artifact',
    models: models === null ? inherited.models : (models ?? effective.models),
    fallbackModels:
      (fallbackModels === null ? inherited.fallbackModels : (fallbackModels ?? effective.fallbackModels)) ?? [],
  };
}

async function prepare(
  body: ReviewSettingsWrite,
  state: ReviewSettingsState,
  mount: ReviewSettingsMount,
  hostHash: string,
  previewOnly: boolean,
  signal?: AbortSignal,
) {
  const seen = new Set<string>();
  const additions = new Set<string>();
  const vision = new Set<string>();
  const edits: PoConfigEdit[] = [];
  let draft: ReviewSettingsPreviewRequest | undefined;
  for (const change of body.changes) {
    const { id, models, fallbackModels, trigger } = change;
    const feature = state.features.find((f) => f.descriptor.id === id);
    if (!feature || seen.has(id)) return fail(400, 'Unknown or duplicate review: ' + id);
    seen.add(id);
    const { descriptor, effective } = feature;
    if (models && models.length > descriptor.maxModels) return fail(400, id + '.models exceeds the reviewer limit.');
    if (
      fallbackModels !== undefined &&
      (!descriptor.fallback || (fallbackModels?.length ?? 0) > (descriptor.maxFallbackModels ?? 2))
    )
      return fail(400, 'Invalid fallback list.');
    if (trigger !== undefined && (!descriptor.triggers || (trigger && !descriptor.triggers.includes(trigger))))
      return fail(400, 'Invalid trigger.');
    const normalized = normalizeDraft(change, feature);
    if (normalized.fallbackModels.some((id) => normalized.models.includes(id)))
      return fail(400, 'Primary and fallback models must be distinct.');
    for (const model of [...(models ?? []), ...(fallbackModels ?? [])]) {
      if (isModelTierName(model)) continue;
      if (!effective.models.includes(model) && !effective.fallbackModels?.includes(model)) {
        additions.add(model);
        if (descriptor.requiresInput === 'image') vision.add(model);
      }
    }
    if (id === 'story') draft = normalized;
    for (const key of ['enabled', 'models', 'fallbackModels', 'trigger'] as const) {
      const value = change[key];
      if (value !== undefined)
        edits.push({
          keyPath: ['review', 'features', id, key],
          ...(value === null ? {} : { value: Array.isArray(value) ? [...value] : value }),
        });
    }
  }
  const live = draft || additions.size ? await catalog(mount) : [];
  const story = state.features.find((f) => f.descriptor.id === 'story');
  const policy =
    draft && story && (await preview(draft, state, hostHash, live ?? [], story, mount.modelTiers?.(), signal));
  if (
    policy &&
    !previewOnly &&
    body.expectedDraftPolicyRevision &&
    (body.expectedHash !== state.hash || body.expectedDraftPolicyRevision !== policy.draftPolicyRevision)
  )
    return Response.json(policy, { status: 409 });
  if (additions.size && !live) return fail(503, 'Connected models are unavailable.');
  for (const model of live ?? [])
    if (!vision.has(model.value) || model.input?.includes('image')) additions.delete(model.value);
  if (additions.size) return fail(400, 'Choose connected models with the required input capabilities.');
  if (policy && !previewOnly && !body.expectedDraftPolicyRevision)
    return fail(400, 'Preview Story review before saving.');
  return { edits, policy };
}

/** Authentication and remote settings step-up are enforced at host ingress. No request can name a file or scope. */
export function createReviewSettingsApi(mount: ReviewSettingsMount): PoApiHandler {
  let closed = false;
  return {
    close() {
      closed = true;
    },
    async fetch(request, admittedMember) {
      const { pathname } = new URL(request.url);
      const previewOnly = pathname === '/preview' && request.method === 'POST';
      if (!previewOnly && pathname !== '/') return fail(404, 'Not found.');
      if (!previewOnly && request.method !== 'GET' && request.method !== 'PUT') return fail(405, 'Method not allowed.');
      try {
        const registry = mount.registry();
        const host = mount.host();
        const workspace = mount.scope === 'workspace' ? mount.workspace?.() : undefined;
        const fs = mount.fs();
        if (closed || !registry || !host || !fs || (mount.scope === 'workspace' && !workspace))
          return fail(503, 'Review settings are unavailable on this host.');
        const target = workspace ?? host;
        const read = async (source: SavedConfigSource) => {
          const state = view(
            registry,
            source,
            await workspace?.read(),
            !workspace || workspace.reviewFeaturesTrusted === true,
          );
          const story = state.features.find((f) => f.descriptor.id === 'story');
          if (!story) return state;
          const interactionCoverage = (await registry.interactionCoverage?.(story.descriptor)) ?? 'unsupported';
          return {
            ...state,
            features: state.features.map((f) => (f === story ? { ...story, interactionCoverage } : f)),
          };
        };
        const respond = async (state: ReviewSettingsState, status = 200) => {
          const story = state.features.find((f) => f.descriptor.id === 'story');
          if (!story) return Response.json(state, { status });
          const resolvedDestinations = await resolveDestinations(
            story.effective,
            (await catalog(mount)) ?? [],
            mount.modelTiers?.(),
            request.signal,
          );
          const consentStatus = !story.effective.enabled
            ? 'disabled'
            : storyConsentMatches(await readStoryConsent(fs, host, mount.path), story.effective, resolvedDestinations)
              ? 'confirmed'
              : 'needs-confirmation';
          return Response.json(
            {
              ...state,
              features: state.features.map((f) =>
                f === story ? { ...story, resolvedDestinations, consentStatus } : f,
              ),
            },
            { status },
          );
        };
        const source = await host.read();
        const before = await read(source);
        if (request.method === 'GET') return respond(before);
        if (!previewOnly && !before.writable) return fail(403, 'Workspace review settings require host admission.');
        const input: unknown = await request.json().catch(() => null);
        if (previewOnly && !Value.Check(ReviewSettingsPreviewRequestSchema, input)) return fail(400, 'Invalid draft.');
        const body = previewOnly
          ? { expectedHash: before.hash, changes: [{ id: 'story', ...(input as ReviewSettingsPreviewRequest) }] }
          : input;
        if (!Value.Check(ReviewSettingsWriteSchema, body))
          return fail(
            400,
            'Check expectedHash and changes. Use unique tier names or provider/model IDs and boolean toggles.',
          );
        if (!previewOnly && workspace && body.changes.some((change) => change.id === 'story'))
          return fail(403, 'Story review is configured on this computer.');
        if (body.expectedHash !== before.hash && !body.expectedDraftPolicyRevision) return respond(before, 409);
        const prepared = await prepare(
          body,
          before,
          mount,
          layerFromText(source.path, source.text).hash,
          previewOnly,
          request.signal,
        );
        if (prepared instanceof Response) return prepared;
        const { policy, edits } = prepared;
        if (previewOnly) return Response.json(policy);
        if (body.expectedHash !== before.hash) return respond(before, 409);
        if (
          closed ||
          request.signal.aborted ||
          mount.registry() !== registry ||
          registry.registryRevision !== before.registryRevision ||
          mount.host() !== host ||
          mount.fs() !== fs ||
          (workspace && (mount.workspace?.() !== workspace || !workspace.reviewFeaturesTrusted))
        )
          return fail(409, 'Review settings changed. Reload before saving.');
        const confirmedBy = admittedMember
          ? JSON.stringify([admittedMember.issuer, admittedMember.subject, admittedMember.org])
          : 'host-settings';
        try {
          await writePoConfigValuesAsync(
            fs,
            target.path,
            edits,
            BACKGROUND_CONTEXT,
            {
              scope: workspace ? 'repository' : 'host',
              path: mount.path,
              expectedHash: before.hash,
            },
            policy
              ? (output) => {
                  const hasTier =
                    policy.normalizedDraft.models.some(isModelTierName) ||
                    policy.normalizedDraft.fallbackModels.some(isModelTierName);
                  return writeStoryConsent(
                    fs,
                    host.path,
                    confirmedConsent(policy, output, confirmedBy, Boolean(mount.modelTiers?.()) && hasTier),
                    mount.path,
                  );
                }
              : undefined,
          );
        } catch (error) {
          if (error instanceof PoConfigConflictError) {
            const fresh = await read(await host.read());
            const story = fresh.features.find((f) => f.descriptor.id === 'story');
            const change = body.changes.find((c) => c.id === 'story');
            if (!policy || !story || !change) return respond(fresh, 409);
            const draft = normalizeDraft(change, story);
            return Response.json(
              await preview(
                draft,
                fresh,
                fresh.hash,
                (await catalog(mount)) ?? [],
                story,
                mount.modelTiers?.(),
                request.signal,
              ),
              { status: 409 },
            );
          }
          throw error;
        }
        if (!workspace) registry.notifyHostWrite?.();
        mount.context.configurationChanged?.();
        return respond(await read(await host.read()));
      } catch (error) {
        mount.context.onNotice(
          'Review settings operation failed: ' + (error instanceof Error ? error.name : 'unknown error'),
        );
        return fail(503, 'Could not read or save review settings. Reload to check the current values.');
      }
    },
  };
}
