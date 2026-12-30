import { type ApiTransport, pluginApiUrl, sessionApiAddress } from '@agimon-ai/po-core/web';
import { browserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';

import type { ContextProjection, ModeProjection } from '../../types/hub';
import {
  MODEL_TIER_NAMES,
  SETTINGS_MODEL_TIERS_API_ROUTE,
  SETTINGS_PINNED_MODELS_API_ROUTE,
  THINKING_LEVELS,
} from '../../types/settings';
import { defaultHostId, splitHostId } from './hostIdentity';

export interface SessionSelectionAnswer {
  preset?: { preset: string; activeLayers: string[] };
  domains?: { domains: string[] };
  profile?: { profile: string | null };
  modes?: ModeProjection;
  context?: ContextProjection;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
function number(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}
function selection(value: unknown): boolean {
  return record(value) && typeof value.preset === 'string' && strings(value.domains) && optionalString(value.profile);
}
function isModeProjection(value: unknown): value is ModeProjection {
  return (
    record(value) &&
    value.version === 1 &&
    number(value.revision) &&
    Array.isArray(value.modes) &&
    value.modes.every(
      (mode: unknown) =>
        record(mode) &&
        typeof mode.id === 'string' &&
        typeof mode.label === 'string' &&
        typeof mode.description === 'string' &&
        typeof mode.order === 'number' &&
        Number.isFinite(mode.order) &&
        ['inactive', 'activating', 'active', 'deactivating'].includes(String(mode.activation)) &&
        typeof mode.condition === 'string' &&
        optionalString(mode.detail) &&
        Array.isArray(mode.actions) &&
        mode.actions.every(
          (action: unknown) =>
            record(action) &&
            typeof action.id === 'string' &&
            typeof action.label === 'string' &&
            typeof action.description === 'string' &&
            typeof action.enabled === 'boolean' &&
            typeof action.needsInput === 'boolean' &&
            optionalString(action.disabledReason),
        ),
    )
  );
}
function context(value: unknown): value is ContextProjection {
  return (
    record(value) &&
    value.version === 1 &&
    number(value.revision) &&
    number(value.totalTokens) &&
    number(value.inactiveTokens) &&
    typeof value.estimator === 'string' &&
    (value.selection === undefined || selection(value.selection)) &&
    (value.systemPrompt === undefined ||
      (record(value.systemPrompt) &&
        number(value.systemPrompt.tokens) &&
        ['base', 'effective'].includes(String(value.systemPrompt.stage)))) &&
    (value.requestTokens === undefined || number(value.requestTokens)) &&
    Array.isArray(value.groups) &&
    value.groups.every(
      (group: unknown) =>
        record(group) &&
        typeof group.id === 'string' &&
        typeof group.label === 'string' &&
        ['preset', 'mode', 'domain', 'shared', 'core'].includes(String(group.kind)) &&
        number(group.tokens) &&
        number(group.inactiveTokens) &&
        Array.isArray(group.items) &&
        group.items.every(
          (item: unknown) =>
            record(item) &&
            typeof item.name === 'string' &&
            ['tool', 'skill'].includes(String(item.itemKind)) &&
            ['extension', 'mcp', 'plugin', 'core'].includes(String(item.source)) &&
            typeof item.owner === 'string' &&
            number(item.tokens) &&
            typeof item.active === 'boolean',
        ),
    )
  );
}

/** Unavailable or invalid parts are omitted so callers retain their last known values. */
export async function fetchSessionSelection(sessionId: string): Promise<SessionSelectionAnswer> {
  const answer: SessionSelectionAnswer = {};
  await Promise.all(
    ['preset', 'domains', 'profile', 'modes', 'context'].map(async (base) => {
      try {
        const response = await browserTransport.fetch(pluginApiUrl(sessionApiAddress(sessionId), base, '/current'), {
          cache: 'no-store',
        });
        if (!response.ok) return;
        const body: unknown = await response.json();
        if (!record(body)) return;
        if (base === 'preset' && typeof body.preset === 'string' && strings(body.activeLayers))
          answer.preset = { preset: body.preset, activeLayers: body.activeLayers };
        if (base === 'domains' && strings(body.domains)) answer.domains = { domains: body.domains };
        if (base === 'profile' && (body.profile === null || typeof body.profile === 'string'))
          answer.profile = { profile: body.profile };
        if (base === 'modes' && isModeProjection(body)) answer.modes = body;
        if (base === 'context' && context(body)) answer.context = body;
      } catch {
        // A failed optional read leaves this part absent, preserving the last value.
        return;
      }
    }),
  );
  return answer;
}

/**
 * Runs one mode action through the modes API and returns the projection it left; throws with the server's reason.
 * Native passes its own host transport; the browser default carries client metadata so Voice can wake this device.
 */
export async function postModeAction(
  sessionId: string,
  mode: string,
  action: string,
  request: ApiTransport = (input, init) => browserTransport.fetch(input, init),
): Promise<ModeProjection> {
  const response = await request(pluginApiUrl(sessionApiAddress(sessionId), 'modes', '/action'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode, action }),
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const reason = record(body) && typeof body.error === 'string' ? body.error : `HTTP ${String(response.status)}`;
    throw new Error(reason);
  }
  if (!isModeProjection(body)) throw new Error('The modes API answered with an unexpected shape.');
  return body;
}

/**
 * The pinned `provider/id` refs of the host that owns the session, which pickers list first.
 * Empty when the host does not answer, so the picker still offers every model. Native passes its own host transport.
 */
function sessionTransport(sessionId: string, request?: ApiTransport): ApiTransport {
  const hostId = splitHostId(sessionId)?.hostId ?? defaultHostId();
  const transport: ApiTransport =
    request ??
    ((input, init) => (hostId === undefined ? browserTransport : browserTransportForHost(hostId)).fetch(input, init));
  return transport;
}

export function tierModelRefs(tiers: unknown): string[] {
  if (!record(tiers)) return [];
  const refs = new Set<string>();
  for (const name of MODEL_TIER_NAMES) {
    const tier = tiers[name];
    if (!record(tier) || !Array.isArray(tier.models)) continue;
    for (const entry of tier.models) {
      if (typeof entry !== 'string') continue;
      const colon = entry.lastIndexOf(':');
      refs.add(
        colon > 0 && THINKING_LEVELS.some((level) => level === entry.slice(colon + 1)) ? entry.slice(0, colon) : entry,
      );
    }
  }
  return [...refs];
}

export async function fetchTierModels(sessionId: string, request?: ApiTransport): Promise<string[]> {
  try {
    const response = await sessionTransport(sessionId, request)(SETTINGS_MODEL_TIERS_API_ROUTE);
    const body: unknown = await response.json();
    return response.ok && record(body) ? tierModelRefs(body.tiers) : [];
  } catch {
    return [];
  }
}

export async function fetchPinnedModels(sessionId: string, request?: ApiTransport): Promise<string[]> {
  const transport = sessionTransport(sessionId, request);
  try {
    const response = await transport(SETTINGS_PINNED_MODELS_API_ROUTE);
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok || !record(body) || !Array.isArray(body.models)) return [];
    return body.models.filter((model): model is string => typeof model === 'string');
  } catch {
    return [];
  }
}
