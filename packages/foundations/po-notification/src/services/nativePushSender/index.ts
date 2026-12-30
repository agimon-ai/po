import type { PoNotificationEntryData } from '@agimon-ai/po-core';

import { createPushTransport, signPushJwt } from './transport';
import type { NativePushSender, NativePushSenderOptions } from './type';

const MAX_PAYLOAD_BYTES = 4096;
const MAX_REF_ID_CHARS = 256;
const MAX_EVENT_KEY_CHARS = 320;
const ALLOWED_REF_KINDS = Object.freeze(['approval', 'feedback', 'idle-feedback']);
const APNS_TOPIC = 'ai.po.app';
// Only documented provider codes may enter diagnostics, never arbitrary response text.
const APNS_REASONS = new Set([
  'BadCollapseId',
  'BadDeviceToken',
  'BadExpirationDate',
  'BadMessageId',
  'BadPriority',
  'BadTopic',
  'DeviceTokenNotForTopic',
  'DuplicateHeaders',
  'IdleTimeout',
  'InvalidPushType',
  'MissingDeviceToken',
  'MissingTopic',
  'PayloadEmpty',
  'TopicDisallowed',
  'BadCertificate',
  'BadCertificateEnvironment',
  'ExpiredProviderToken',
  'Forbidden',
  'InvalidProviderToken',
  'MissingProviderToken',
  'BadPath',
  'MethodNotAllowed',
  'Unregistered',
  'PayloadTooLarge',
  'TooManyProviderTokenUpdates',
  'TooManyRequests',
  'InternalServerError',
  'ServiceUnavailable',
  'Shutdown',
]);
const OAUTH_URL = 'https://oauth2.googleapis.com/token';
const FCM_ERROR_TYPE = 'type.googleapis.com/google.firebase.fcm.v1.FcmError';
const encoder = new TextEncoder();

function parse(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  } // Malformed provider responses never invalidate registrations.
}

function payload(
  notification: PoNotificationEntryData,
  build: (text: { title: string; subtitle: string; body: string }) => object,
): string {
  const text = { title: notification.title, subtitle: notification.subtitle, body: notification.body };
  let result = JSON.stringify(build(text));
  // Measure the full serialized envelope, including escaped text and the FCM token.
  for (const field of ['body', 'subtitle', 'title'] as const) {
    if (encoder.encode(result).length <= MAX_PAYLOAD_BYTES) break;
    const points = Array.from(text[field]);
    let low = 0;
    let high = points.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      text[field] = points.slice(0, middle).join('');
      if (encoder.encode(JSON.stringify(build(text))).length <= MAX_PAYLOAD_BYTES) low = middle;
      else high = middle - 1;
    }
    text[field] = points.slice(0, low).join('');
    result = JSON.stringify(build(text));
  }
  if (encoder.encode(result).length > MAX_PAYLOAD_BYTES) throw new Error('Push payload too large');
  return result;
}

export function createNativePushSender(options: NativePushSenderOptions): NativePushSender {
  const transport = options.request
    ? { request: options.request, close: undefined }
    : createPushTransport(options.hostNetwork, options.runEffect);
  const request = transport.request;
  const now = options.now ?? Date.now;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, Math.min(options.timeoutMs!, 30_000)) : 10_000;
  let closed = false;
  let apnsJwt: { value: string; expires: number } | undefined;
  let oauth: { value: string; expires: number } | undefined;
  let oauthPending: Promise<string> | undefined;

  async function accessToken(): Promise<string> {
    if (oauth && now() < oauth.expires) return oauth.value;
    if (oauthPending) return oauthPending;
    oauthPending = (async () => {
      const credentials = options.fcm!;
      const issued = Math.floor(now() / 1000);
      const assertion = signPushJwt(
        { alg: 'RS256', typ: 'JWT' },
        {
          iss: credentials.clientEmail,
          scope: 'https://www.googleapis.com/auth/firebase.messaging',
          aud: OAUTH_URL,
          iat: issued,
          exp: issued + 3600,
        },
        credentials.privateKey,
        'RS256',
        options.hostCrypto,
      );
      const response = await request({
        url: OAUTH_URL,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
        timeoutMs,
      });
      const data = parse(response.body);
      if (
        response.status !== 200 ||
        typeof data.access_token !== 'string' ||
        !data.access_token ||
        typeof data.expires_in !== 'number' ||
        !Number.isFinite(data.expires_in) ||
        data.expires_in <= 0
      )
        throw new Error('OAuth failed');
      oauth = { value: data.access_token, expires: now() + Math.max(0, Math.min(data.expires_in, 3600) - 60) * 1000 };
      return oauth.value;
    })();
    try {
      return await oauthPending;
    } finally {
      oauthPending = undefined;
    }
  }

  async function apnsRequest(
    token: string,
    environment: 'development' | 'production',
    body: string,
    liveActivity = false,
  ) {
    const credentials = options.apns!;
    if (!apnsJwt || now() >= apnsJwt.expires) {
      apnsJwt = {
        value: signPushJwt(
          { alg: 'ES256', kid: credentials.keyId },
          {
            iss: credentials.teamId,
            iat: Math.floor(now() / 1000),
          },
          credentials.key,
          'ES256',
          options.hostCrypto,
        ),
        expires: now() + 50 * 60_000,
      };
    }
    return request({
      url: `https://${environment === 'development' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com'}/3/device/${encodeURIComponent(token)}`,
      http2: true,
      timeoutMs,
      headers: {
        authorization: `bearer ${apnsJwt.value}`,
        'apns-topic': liveActivity ? `${APNS_TOPIC}.push-type.liveactivity` : APNS_TOPIC,
        'apns-push-type': liveActivity ? 'liveactivity' : 'alert',
        'apns-priority': '10',
        'apns-expiration': '0',
        'content-type': 'application/json',
      },
      body,
    });
  }

  function apnsOutcome(response: { status: number; body: string }): { invalid: boolean } {
    const value = parse(response.body).reason;
    const reason = typeof value === 'string' && APNS_REASONS.has(value) ? value : undefined;
    const invalid =
      (response.status === 410 && reason === 'Unregistered') ||
      (response.status === 400 && reason === 'BadDeviceToken');
    if (invalid || response.status < 200 || response.status >= 300)
      options.diagnostic?.({
        provider: 'apns',
        outcome: invalid ? 'invalid' : 'failed',
        status: response.status,
        ...(reason ? { reason } : {}),
      });
    return { invalid };
  }

  return {
    async send(registration, notification, sessionId, meta) {
      const provider = registration.platform === 'ios' ? 'apns' : 'fcm';
      if (closed || !options[provider]) {
        options.diagnostic?.({ provider, outcome: 'unavailable' });
        return { invalid: false };
      }
      try {
        const rawRefKind = meta?.refKind ?? notification.ref?.kind;
        const rawRefId = meta?.refId ?? notification.ref?.id;
        // Only the host's addressed delivery may request message routing, never an extension entry.
        const refKind =
          meta?.refKind === 'message' || meta?.refKind === 'objectives'
            ? meta.refKind
            : typeof rawRefKind === 'string' && ALLOWED_REF_KINDS.includes(rawRefKind)
              ? rawRefKind
              : undefined;
        const refId =
          refKind && typeof rawRefId === 'string' && rawRefId.trim()
            ? rawRefId.trim().slice(0, MAX_REF_ID_CHARS)
            : undefined;
        const eventKey =
          typeof meta?.eventKey === 'string' && meta.eventKey.trim()
            ? meta.eventKey.trim().slice(0, MAX_EVENT_KEY_CHARS)
            : undefined;
        const data = {
          ...(registration.hostRef ? { hostRef: registration.hostRef } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(refKind && refId ? { refKind, refId } : {}),
          ...(eventKey ? { eventKey } : {}),
        };
        let response;
        if (registration.platform === 'ios') {
          // Expo iOS reads custom remote data from userInfo.body.
          return apnsOutcome(
            await apnsRequest(
              registration.token,
              registration.environment,
              payload(notification, (text) => ({ aps: { alert: text, sound: 'default' }, data, body: data })),
            ),
          );
        } else {
          const body = payload(notification, (text) => ({
            message: {
              token: registration.token,
              data,
              notification: { title: text.title, body: [text.subtitle, text.body].filter(Boolean).join('\n') },
              // ponytail: zero TTL, no offline delivery; an outbox would own delayed sends.
              android: { ttl: '0s', priority: 'HIGH', notification: { channel_id: 'po-notifications' } },
            },
          }));
          const token = await accessToken();
          if (closed) return { invalid: false };
          response = await request({
            url: `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(options.fcm!.projectId)}/messages:send`,
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body,
            timeoutMs,
          });
          const error = parse(response.body).error;
          if (
            response.status === 404 &&
            error &&
            typeof error === 'object' &&
            'details' in error &&
            Array.isArray(error.details) &&
            error.details.some(
              (detail: unknown) =>
                detail &&
                typeof detail === 'object' &&
                '@type' in detail &&
                detail['@type'] === FCM_ERROR_TYPE &&
                'errorCode' in detail &&
                detail.errorCode === 'UNREGISTERED',
            )
          ) {
            options.diagnostic?.({
              provider,
              outcome: 'invalid',
              status: response.status,
            });
            return { invalid: true };
          }
        }
        if (response.status < 200 || response.status >= 300)
          options.diagnostic?.({ provider, outcome: 'failed', status: response.status });
      } catch {
        // Never expose provider bodies, credentials, device tokens, or network errors.
        options.diagnostic?.({ provider, outcome: 'failed' });
      }
      return { invalid: false };
    },
    async sendLiveActivity(registration, update) {
      if (closed || !options.apns) {
        options.diagnostic?.({ provider: 'apns', outcome: 'unavailable' });
        return { invalid: false };
      }
      try {
        for (const time of [update.timestamp, update.staleDate, update.dismissalDate]) {
          if (time !== undefined && (!Number.isSafeInteger(time) || time < 0))
            throw new Error('Invalid APNs timestamp');
        }
        const body = JSON.stringify({
          aps: {
            timestamp: update.timestamp,
            event: update.event,
            'content-state': { name: update.contentState.name, props: JSON.stringify(update.contentState.props) },
            ...(update.staleDate === undefined ? {} : { 'stale-date': update.staleDate }),
            ...(update.dismissalDate === undefined ? {} : { 'dismissal-date': update.dismissalDate }),
          },
        });
        // Activity state must stay intact. Measure the complete escaped UTF-8 envelope.
        if (encoder.encode(body).length > MAX_PAYLOAD_BYTES) throw new Error('Push payload too large');
        return apnsOutcome(await apnsRequest(registration.activityToken, registration.environment, body, true));
      } catch {
        // Same safe diagnostics as alerts, including signing, transport and cancellation failures.
        options.diagnostic?.({ provider: 'apns', outcome: 'failed' });
        return { invalid: false };
      }
    },
    close() {
      closed = true;
      apnsJwt = undefined;
      oauth = undefined;
      transport.close?.();
    },
  };
}
