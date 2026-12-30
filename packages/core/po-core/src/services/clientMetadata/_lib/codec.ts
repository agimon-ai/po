import type { PoClientMetadata, PoClientMetadataResult, PoClientMetadataSource } from '../../../schemas/clientMetadata';

export const PO_CLIENT_METADATA_HEADER = 'x-po-client-metadata';
const PO_CLIENT_METADATA_QUERY = 'poClient';
export const MAX_PO_CLIENT_METADATA_ENCODED_BYTES = 2048;
const MAX_TEXT_LENGTH = 64;

export function isPoClientToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value);
}

export function normalizeClientDeviceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.replaceAll(/[\p{Cc}\p{Cf}]/gu, '').trim();
  const length = Array.from(name).length;
  return length >= 1 && length <= MAX_TEXT_LENGTH ? name : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validate(value: unknown): PoClientMetadataResult {
  if (!record(value)) return { status: 'invalid' };
  if (Number.isSafeInteger(value.version) && value.version !== 1) return { status: 'unsupported' };
  const deviceName = normalizeClientDeviceName(value.deviceName);
  if (
    value.version !== 1 ||
    !isPoClientToken(value.deviceId) ||
    (value.instanceId !== undefined && !isPoClientToken(value.instanceId)) ||
    typeof value.clientKind !== 'string' ||
    !['web', 'desktop', 'ios', 'android'].includes(value.clientKind) ||
    deviceName === undefined ||
    !Number.isSafeInteger(value.nameUpdatedAt) ||
    typeof value.nameUpdatedAt !== 'number' ||
    value.nameUpdatedAt < 0
  )
    return { status: 'invalid' };
  for (const key of ['browser', 'platform']) {
    if (
      value[key] !== undefined &&
      (normalizeClientDeviceName(value[key]) === undefined || normalizeClientDeviceName(value[key]) !== value[key])
    )
      return { status: 'invalid' };
  }
  return {
    status: 'ok',
    metadata: {
      version: 1,
      deviceId: value.deviceId,
      ...(value.instanceId === undefined ? {} : { instanceId: value.instanceId as string }),
      clientKind: value.clientKind as PoClientMetadata['clientKind'],
      deviceName,
      nameUpdatedAt: value.nameUpdatedAt,
      ...(value.browser === undefined ? {} : { browser: value.browser as string }),
      ...(value.platform === undefined ? {} : { platform: value.platform as string }),
    },
  };
}

function encode(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
}

/** Outbound misuse throws; inbound parsing always returns a verdict. */
export function encodePoClientMetadata(metadata: PoClientMetadata): string {
  const result = validate(metadata);
  if (result.status !== 'ok') throw new Error('Invalid Po client metadata');
  const encoded = encode(result.metadata);
  if (encoded.length > MAX_PO_CLIENT_METADATA_ENCODED_BYTES)
    throw new Error('Po client metadata exceeds encoded limit');
  return encoded;
}

export function poClientMetadataPreface(metadata: PoClientMetadata): { poClient: PoClientMetadata } {
  const result = poClientMetadataFrom({ header: encodePoClientMetadata(metadata) });
  if (result.status !== 'ok') throw new Error('Invalid Po client metadata');
  return { poClient: result.metadata };
}

/** Header and query contain base64url UTF-8 JSON; the decrypted preface contains an object. */
export function poClientMetadataFrom(source: PoClientMetadataSource): PoClientMetadataResult {
  try {
    if ('preface' in source) {
      if (!record(source.preface) || !Object.hasOwn(source.preface, PO_CLIENT_METADATA_QUERY))
        return { status: 'absent' };
      if (Object.keys(source.preface).length !== 1) return { status: 'invalid' };
      if (encode(source.preface.poClient).length > MAX_PO_CLIENT_METADATA_ENCODED_BYTES) return { status: 'invalid' };
      return validate(source.preface.poClient);
    }
    let encoded: string | null | undefined;
    if ('query' in source) {
      const values = source.query.getAll(PO_CLIENT_METADATA_QUERY);
      if (values.length > 1) return { status: 'invalid' };
      encoded = values[0];
    } else encoded = source.header;
    if (encoded === null || encoded === undefined) return { status: 'absent' };
    if (encoded.length > MAX_PO_CLIENT_METADATA_ENCODED_BYTES || !/^[A-Za-z0-9_-]+$/u.test(encoded))
      return { status: 'invalid' };
    const binary = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Reject noncanonical encodings, including nonzero padding bits.
    if (btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '') !== encoded)
      return { status: 'invalid' };
    return validate(JSON.parse(text));
  } catch {
    return { status: 'invalid' };
  }
}
