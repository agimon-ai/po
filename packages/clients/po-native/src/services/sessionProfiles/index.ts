import { t } from '@agimon-ai/po-core/native';
import { pluginApiUrl, sessionApiAddress } from '@agimon-ai/po-core/web';
import { parseProfileCatalog } from '@agimon-ai/po-web-components/text';
import { Result, Schema } from 'effect';

import { hostApiTransport } from '../apiTransport';
import type {
  ProfileApiFailure,
  ProfileCatalog,
  ProfileCatalogResult,
  ProfileChoiceRow,
  ProfileSelectionResult,
} from './type';

export type { ProfileCatalog, ProfileCatalogResult, ProfileSelectionResult } from './type';

const UNAVAILABLE = 'Could not reach the session. Try again.';
const encodeSelection = Schema.encodeResult(
  Schema.fromJsonString(Schema.Struct({ profile: Schema.NullOr(Schema.String) })),
);
const DISPATCH_ERRORS: readonly string[] = [
  'Session selection is not ready.',
  'Session selection changed before dispatch.',
];
const SAFE_ERRORS: Readonly<Partial<Record<number, readonly string[]>>> = {
  400: ['Invalid profile selection'],
  404: ['Unknown profile', 'Session agent unavailable'],
  503: [
    'Profiles are not ready. Try again.',
    'Profile integration is unavailable. Restore its credential or choose another profile.',
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failure(status: number, body: unknown): ProfileApiFailure {
  const error = isRecord(body) && typeof body.error === 'string' ? body.error : undefined;
  if (status === 503 && error !== undefined && DISPATCH_ERRORS.includes(error)) return { kind: 'recover' };
  return {
    kind: 'error',
    message: error !== undefined && SAFE_ERRORS[status]?.includes(error) ? error : UNAVAILABLE,
  };
}

/** The session catalog, through its owning computer's transport. No dialog claim is involved. */
export async function loadSessionProfiles(sessionId: string, signal: AbortSignal): Promise<ProfileCatalogResult> {
  try {
    signal.throwIfAborted();
    const response = await hostApiTransport(pluginApiUrl(sessionApiAddress(sessionId), 'profile', '/profiles'), {
      signal,
      cache: 'no-store',
    });
    const body: unknown = await response.json();
    signal.throwIfAborted();
    if (!response.ok) return failure(response.status, body);
    const catalog = parseProfileCatalog(body);
    return catalog === undefined ? { kind: 'error', message: UNAVAILABLE } : { kind: 'ok', catalog };
  } catch {
    signal.throwIfAborted();
    return { kind: 'error', message: UNAVAILABLE };
  }
}

/** Success means applied. A lost response is not permission to replay an already queued change. */
export async function selectSessionProfile(
  sessionId: string,
  profile: string | null,
  signal: AbortSignal,
): Promise<ProfileSelectionResult> {
  try {
    signal.throwIfAborted();
    const response = await hostApiTransport(pluginApiUrl(sessionApiAddress(sessionId), 'profile', '/current'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: Result.getOrThrow(encodeSelection({ profile })),
      signal,
    });
    const body: unknown = await response.json();
    signal.throwIfAborted();
    if (!response.ok) return failure(response.status, body);
    if (!isRecord(body) || (body.profile !== null && (typeof body.profile !== 'string' || body.profile === '')))
      return { kind: 'error', message: UNAVAILABLE };
    return { kind: 'ok', profile: body.profile };
  } catch {
    signal.throwIfAborted();
    return { kind: 'error', message: UNAVAILABLE };
  }
}

/** Labels are presentation; row values and checkmarks always use the profile name. */
export function profileChoices(catalog: ProfileCatalog, current: string | null | undefined): ProfileChoiceRow[] {
  return [
    { key: '', label: t('native.profile.none', 'None'), on: current !== undefined && !current },
    ...catalog.profiles.map(({ name, identity }) => ({
      key: name,
      label: identity?.name ?? name,
      ...(identity?.role === undefined ? {} : { hint: identity.role }),
      on: name === current,
    })),
  ];
}
