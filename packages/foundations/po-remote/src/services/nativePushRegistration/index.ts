import { canonicalLocale } from '@agimon-ai/po-core/locale';

import { LIVE_ACTIVITY_MAX_LIFETIME_MS } from '../../constants/remoteContract';
import type { LiveActivityRegistration, NativePushRegistration } from '../../types/remoteContract';
import type { TrustedDevicePlatform } from '../../types/remoteContract';

const MAX_TOKEN_LENGTH = 4096;
// APNs tokens are opaque bytes. Validate hex encoding without assuming a fixed token length.
const APNS_TOKEN = /^(?:[a-fA-F0-9]{2})+$/u;
const FCM_TOKEN = /^[A-Za-z0-9_:.-]+$/u;

/** Strict wire/disk validation. Return a detached value, never caller-owned metadata. */
export function parseNativePushRegistration(
  value: unknown,
  platform?: TrustedDevicePlatform,
): NativePushRegistration | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (
    body.hostRef !== undefined &&
    (typeof body.hostRef !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(body.hostRef))
  )
    return undefined;
  const locale = body.locale === undefined ? undefined : canonicalLocale(body.locale);
  if (body.locale !== undefined && locale === undefined) return undefined;
  const attribution = {
    ...(body.hostRef === undefined ? {} : { hostRef: body.hostRef as string }),
    ...(locale === undefined ? {} : { locale }),
  };
  if (platform !== undefined && body.platform !== platform) return undefined;
  if (typeof body.token !== 'string' || body.token.length === 0 || body.token.length > MAX_TOKEN_LENGTH)
    return undefined;
  if (body.platform === 'ios') {
    if (
      Object.keys(body).some((key) => !['platform', 'token', 'environment', 'hostRef', 'locale'].includes(key)) ||
      !APNS_TOKEN.test(body.token) ||
      (body.environment !== 'development' && body.environment !== 'production')
    )
      return undefined;
    return { ...attribution, platform: 'ios', token: body.token.toLowerCase(), environment: body.environment };
  }
  if (
    body.platform !== 'android' ||
    Object.keys(body).some((key) => !['platform', 'token', 'hostRef', 'locale'].includes(key)) ||
    !FCM_TOKEN.test(body.token)
  )
    return undefined;
  return { ...attribution, platform: 'android', token: body.token };
}

export function sameNativePushRegistration(a: NativePushRegistration, b: NativePushRegistration): boolean {
  return (
    a.platform === b.platform &&
    a.token === b.token &&
    a.hostRef === b.hostRef &&
    (a.platform !== 'ios' || (b.platform === 'ios' && a.environment === b.environment))
  );
}

/** Strict allowlist shared by sealed enrollment and disk restore. No arbitrary widget props survive. */
export function parseLiveActivityRegistration(value: unknown): LiveActivityRegistration | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const body = value as LiveActivityRegistration;
  const keys = [
    'platform',
    'activityId',
    'sessionId',
    'token',
    'environment',
    'startedAt',
    'expiresAt',
    'presentation',
  ];
  if (
    Object.keys(body).some((key) => !keys.includes(key)) ||
    body.platform !== 'ios' ||
    typeof body.activityId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(body.activityId) ||
    typeof body.sessionId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(body.sessionId) ||
    typeof body.token !== 'string' ||
    body.token.length > MAX_TOKEN_LENGTH ||
    !APNS_TOKEN.test(body.token) ||
    !['development', 'production'].includes(body.environment) ||
    !Number.isSafeInteger(body.startedAt) ||
    !Number.isSafeInteger(body.expiresAt) ||
    body.startedAt < 0 ||
    body.expiresAt <= body.startedAt ||
    body.expiresAt - body.startedAt > LIVE_ACTIVITY_MAX_LIFETIME_MS
  )
    return undefined;
  const p = body.presentation;
  if (
    !p ||
    typeof p !== 'object' ||
    Array.isArray(p) ||
    JSON.stringify(p).length > 3000 ||
    Object.keys(p).some(
      (key) => !['nameFallback', 'initials', 'avatar', 'labels', 'approvalLabel', 'themes', 'spacing'].includes(key),
    )
  )
    return undefined;
  const text = (v: unknown, max: number): v is string =>
    // oxlint-disable-next-line no-control-regex -- Reject control characters in persisted presentation text.
    typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);
  if (
    (p.nameFallback !== undefined && !text(p.nameFallback, 160)) ||
    !text(p.initials, 8) ||
    !text(p.approvalLabel, 160) ||
    (p.avatar !== undefined &&
      (typeof p.avatar !== 'string' ||
        p.avatar.length > 512 ||
        // expo-widgets' widgetsDirectory is the App Group's ExpoWidgets folder; avatars live beneath it.
        !/^file:\/\/\/(?:private\/)?var\/mobile\/Containers\/Shared\/AppGroup\/[A-Fa-f0-9-]{36}\/ExpoWidgets\/po-session-avatars\/[A-Za-z0-9_-]+\.(png|jpeg|webp)$/u.test(
          p.avatar,
        ) ||
        p.avatar.split('/').includes('..'))) ||
    !(typeof p.spacing === 'number' && Number.isFinite(p.spacing) && p.spacing > 0 && p.spacing <= 64)
  )
    return undefined;
  const statuses = ['working', 'question', 'approval', 'finished', 'stale', 'unavailable'];
  if (
    !p.labels ||
    Object.keys(p.labels).length !== statuses.length ||
    !statuses.every((key) => text((p.labels as Record<string, unknown>)[key], 160))
  )
    return undefined;
  if (!p.themes || Object.keys(p.themes).length !== 2) return undefined;
  for (const scheme of ['light', 'dark'] as const) {
    const colors = p.themes[scheme];
    if (
      !colors ||
      Object.keys(colors).length !== 6 ||
      !['hi', 'dim', 'panel', 'green', 'magenta', 'tint'].every((key) => {
        const color = (colors as Record<string, unknown>)[key];
        return typeof color === 'string' && /^#[a-fA-F0-9]{6}(?:[a-fA-F0-9]{2})?$/u.test(color);
      })
    )
      return undefined;
  }
  return structuredClone({ ...body, token: body.token.toLowerCase() });
}
