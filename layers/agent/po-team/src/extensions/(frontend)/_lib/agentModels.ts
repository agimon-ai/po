import { parseModelChoice, t, type ModelChoiceTier } from '@agimon-ai/po-core/web';

import {
  TEAM_AGENTS_ROUTE,
  TEAM_SETTINGS_API_BASE_PATH,
  TEAM_THINKING_LEVELS,
  type TeamAgentModelDraft,
  type TeamAgentModelOption,
  type TeamAgentModelRow,
  type TeamAgentModelsScope,
  type TeamSettingsAgent,
} from '../../../types/teamSettings';

type Transport = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_MODEL_KEY = 'subagents.model';
const FALLBACK_MODELS_KEY = 'subagents.fallbackModels';
const NO_FILE_DESCRIPTION = 'Loaded by a plugin or domain when a session starts.';

/** One key as the host settings API reports it. */
interface ValueView {
  value?: string;
  origin: 'host' | 'repository' | 'default';
}

/** What the host settings API reads back: values by dotted key, and each file's hash for the write. */
export interface AgentModelsConfig {
  repoRoot: string;
  values: Record<string, ValueView>;
  hashes: Record<TeamAgentModelsScope, string>;
}

/** The host settings key for one agent's model or thinking. */
function agentKey(agent: string, key: 'model' | 'thinking'): string {
  return `subagents.agents.${agent}.${key}`;
}

/** Where a page's requests go: the host mount, or one workspace's mount. */
export function settingsRoutes(workspaceId: string | undefined) {
  const prefix = workspaceId === undefined ? '/api' : `/api/workspaces/${encodeURIComponent(workspaceId)}`;
  return {
    agents: `${prefix}/plugins/${TEAM_SETTINGS_API_BASE_PATH}${TEAM_AGENTS_ROUTE}`,
    read: `${prefix}/settings`,
    write: `${prefix}/settings/value`,
    // Signed-in models belong to the machine, so every page asks the host.
    models: '/api/plugins/po/models',
  };
}

/** A model id without a known `:thinking` suffix, which is how the signed-in list spells it. */
function baseModel(model: string): string {
  const at = model.lastIndexOf(':');
  return at !== -1 && TEAM_THINKING_LEVELS.includes(model.slice(at + 1)) ? model.slice(0, at) : model;
}

export interface RunsOnInput {
  /** The agent's own setting, from whichever config.yaml decides it. */
  setting?: string;
  /** The model its agent file names. */
  file?: string;
  /** `subagents.model`, then `subagents.fallbackModels`. */
  defaults: readonly string[];
  /** Signed-in model ids; empty when the machine cannot list them, which checks nothing. */
  available: readonly string[];
}

const TIER_LABELS: Readonly<Record<ModelChoiceTier, string>> = {
  fast: 'Fast tier',
  standard: 'Standard tier',
  strong: 'Strong tier',
};

/**
 * The model a new run of this agent starts on, in the order Team resolves it: a model this machine is
 * not signed in to is skipped for the next one. Tier names resolve at runtime and display by tier name.
 * Undefined when none fits; the run then uses the session's own model.
 */
export function runsOn(input: RunsOnInput): TeamAgentModelRow['runsOn'] {
  const signedIn = new Set(input.available);
  const resolve = (model: string | undefined): string | undefined => {
    if (model === undefined || model.trim() === '') return undefined;
    const parsed = parseModelChoice(model);
    if (parsed?.kind === 'tier') return TIER_LABELS[parsed.tier];
    return signedIn.size === 0 || signedIn.has(baseModel(model)) ? model : undefined;
  };
  const fromSetting = resolve(input.setting);
  if (fromSetting !== undefined) return { model: fromSetting, from: 'agent setting' };
  const fromFile = resolve(input.file);
  if (fromFile !== undefined) return { model: fromFile, from: 'agent file' };
  for (const candidate of input.defaults) {
    const fromDefault = resolve(candidate);
    if (fromDefault !== undefined) return { model: fromDefault, from: 'team default' };
  }
  return undefined;
}

/** A list the settings API sends stringified, such as `a/one, b/two`. */
function listValue(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** The rows the page shows, from the agent list, this scope's settings and the signed-in models. */
export function agentRows(
  found: readonly TeamSettingsAgent[],
  config: AgentModelsConfig,
  scope: TeamAgentModelsScope,
  models: readonly TeamAgentModelOption[],
): TeamAgentModelRow[] {
  const at = (key: string): ValueView | undefined => config.values[key];
  const defaults = [at(DEFAULT_MODEL_KEY)?.value, ...listValue(at(FALLBACK_MODELS_KEY)?.value)].filter(
    (model): model is string => Boolean(model),
  );
  const available = models.map((model) => model.value);
  return found.map((agent) => {
    const model = at(agentKey(agent.name, 'model'));
    const thinking = at(agentKey(agent.name, 'thinking'));
    const here = {
      ...(model?.origin === scope && model.value ? { model: model.value } : {}),
      ...(thinking?.origin === scope && thinking.value ? { thinking: thinking.value } : {}),
    };
    const resolved = runsOn({ setting: model?.value, file: agent.model, defaults, available });
    return {
      name: agent.name,
      description: agent.description || NO_FILE_DESCRIPTION,
      ...(resolved ? { runsOn: resolved } : {}),
      ...(Object.keys(here).length > 0 ? { here } : {}),
      ...(scope === 'repository' && (model?.origin === 'host' || thinking?.origin === 'host')
        ? { fromHost: true }
        : {}),
    };
  });
}

/** One edit per drafted key; null clears it. */
export function draftEdits(drafts: Readonly<Record<string, TeamAgentModelDraft>>) {
  return Object.entries(drafts).flatMap(([agent, draft]) =>
    (['model', 'thinking'] as const)
      .filter((key) => draft[key] !== undefined)
      .map((key) => ({ keyPath: ['subagents', 'agents', agent, key], value: draft[key] ?? null })),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return text === '' ? undefined : (JSON.parse(text) as unknown);
  } catch {
    // A body that is not JSON carries no error text worth showing; the status says enough.
    return undefined;
  }
}

function failure(body: unknown, status: number): string {
  return isRecord(body) && typeof body.error === 'string' && body.error !== ''
    ? body.error
    : t('team.error.status', 'Po answered {status}.', { status });
}

/** Agents, this scope's settings for them and the signed-in models. Throws with text the page can show. */
export async function loadAgentModels(
  request: Transport,
  workspaceId: string | undefined,
): Promise<{ agents: TeamSettingsAgent[]; config: AgentModelsConfig; models: TeamAgentModelOption[] }> {
  const routes = settingsRoutes(workspaceId);
  const listed = await request(routes.agents);
  const listBody = await readBody(listed);
  if (!listed.ok || !isRecord(listBody) || !Array.isArray(listBody.agents))
    throw new Error(failure(listBody, listed.status));
  const agents = listBody.agents as TeamSettingsAgent[];
  const search = new URLSearchParams();
  for (const key of [DEFAULT_MODEL_KEY, FALLBACK_MODELS_KEY]) search.append('key', key);
  for (const agent of agents) {
    search.append('keyPath', JSON.stringify(['subagents', 'agents', agent.name, 'model']));
    search.append('keyPath', JSON.stringify(['subagents', 'agents', agent.name, 'thinking']));
  }
  const [read, signedIn] = await Promise.all([request(`${routes.read}?${search.toString()}`), request(routes.models)]);
  const config = await readBody(read);
  if (!read.ok || !isRecord(config) || typeof config.repoRoot !== 'string' || !isRecord(config.values))
    throw new Error(failure(config, read.status));
  // No signed-in list means no picker entries; every model then counts as available.
  const modelsBody = await readBody(signedIn);
  const models =
    signedIn.ok && isRecord(modelsBody) && Array.isArray(modelsBody.models)
      ? (modelsBody.models as TeamAgentModelOption[])
      : [];
  return { agents, config: config as unknown as AgentModelsConfig, models };
}

/** The host's Model tiers route, the same one the Model tiers settings page reads. */
const MODEL_TIERS_ROUTE = '/api/plugins/po/model-tiers';
const THINKING_SUFFIXES = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** What each tier runs now, for Model choice rows: its lead model and thinking. */
export type ModelTierSummaries = Partial<Record<ModelChoiceTier, { model?: string; thinking?: string }>>;

/** Each tier's lead model and thinking; an unreadable answer shows no live models rather than failing the page. */
export async function loadModelTierSummaries(request: Transport): Promise<ModelTierSummaries> {
  const response = await request(MODEL_TIERS_ROUTE).catch(() => undefined);
  const body = response?.ok ? await readBody(response) : undefined;
  if (!isRecord(body) || !isRecord(body.tiers)) return {};
  const summaries: ModelTierSummaries = {};
  for (const tier of ['fast', 'standard', 'strong'] as const) {
    const entry = body.tiers[tier];
    const first =
      isRecord(entry) && Array.isArray(entry.models) && typeof entry.models[0] === 'string'
        ? entry.models[0].trim()
        : '';
    const tierThinking = isRecord(entry) && typeof entry.thinking === 'string' ? entry.thinking : undefined;
    if (first === '') {
      summaries[tier] = {};
      continue;
    }
    const colon = first.lastIndexOf(':');
    const suffix = colon > 0 ? first.slice(colon + 1) : undefined;
    const known = suffix !== undefined && THINKING_SUFFIXES.has(suffix);
    const thinking = known ? suffix : tierThinking;
    summaries[tier] = { model: known ? first.slice(0, colon) : first, ...(thinking ? { thinking } : {}) };
  }
  return summaries;
}

/** One checked write of every draft; `stale` means the file changed since it was read. */
export async function saveAgentModels(
  requestWithStepUp: Transport,
  workspaceId: string | undefined,
  write: {
    config: AgentModelsConfig;
    scope: TeamAgentModelsScope;
    drafts: Readonly<Record<string, TeamAgentModelDraft>>;
  },
): Promise<{ ok: true } | { ok: false; stale: boolean; error: string }> {
  const response = await requestWithStepUp(settingsRoutes(workspaceId).write, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repoRoot: write.config.repoRoot,
      scope: write.scope,
      edits: draftEdits(write.drafts),
      expectedHash: write.config.hashes[write.scope],
    }),
  });
  if (response.ok) return { ok: true };
  const body = await readBody(response);
  const stale = response.status === 409 && isRecord(body) && typeof body.hash === 'string';
  return { ok: false, stale, error: failure(body, response.status) };
}
