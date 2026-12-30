import { describe, expect, it } from 'vitest';

import {
  deviceLabelFor,
  encodePoClientMetadata,
  isPoClientToken,
  normalizeClientDeviceName,
  poClientMetadataFrom,
  poClientMetadataPreface,
  type PoClientMetadata,
} from '../../src/exports/clientMetadata';

const metadata: PoClientMetadata = {
  version: 1,
  deviceId: 'device_1',
  clientKind: 'web',
  deviceName: 'Máy tính 日本 🪷',
  nameUpdatedAt: 0,
};
const headerFor = (value: unknown) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');

describe('client metadata', () => {
  it('round trips Unicode device-only records through every carrier', () => {
    const encoded = encodePoClientMetadata(metadata);
    const expected = { status: 'ok', metadata };
    expect(poClientMetadataFrom({ header: encoded })).toEqual(expected);
    expect(poClientMetadataFrom({ query: new URLSearchParams({ poClient: encoded }) })).toEqual(expected);
    expect(poClientMetadataFrom({ preface: poClientMetadataPreface(metadata) })).toEqual(expected);
  });
  it('retains optional instance and bounded labels', () => {
    const value = { ...metadata, instanceId: 'tab-1', browser: 'Chrome', platform: 'Mac' };
    expect(poClientMetadataFrom({ header: encodePoClientMetadata(value) })).toEqual({ status: 'ok', metadata: value });
  });
  it('distinguishes absent, unsupported and invalid without throwing', () => {
    expect(poClientMetadataFrom({})).toEqual({ status: 'absent' });
    expect(poClientMetadataFrom({ query: new URLSearchParams() })).toEqual({ status: 'absent' });
    expect(poClientMetadataFrom({ preface: { t: 'frame' } })).toEqual({ status: 'absent' });
    expect(poClientMetadataFrom({ header: headerFor({ ...metadata, version: 2 }) })).toEqual({ status: 'unsupported' });
    for (const header of ['', '!', 'A', '_w', 'e31', 'a'.repeat(2049), headerFor(null)])
      expect(poClientMetadataFrom({ header })).toEqual({ status: 'invalid' });
  });
  it('rejects duplicate query parameters and ambiguous prefaces', () => {
    const encoded = encodePoClientMetadata(metadata);
    expect(poClientMetadataFrom({ query: new URLSearchParams(`poClient=${encoded}&poClient=${encoded}`) })).toEqual({
      status: 'invalid',
    });
    expect(poClientMetadataFrom({ preface: { poClient: metadata, t: 'frame' } })).toEqual({ status: 'invalid' });
    expect(poClientMetadataFrom({ preface: { poClient: null } })).toEqual({ status: 'invalid' });
    expect(poClientMetadataFrom({ preface: { poClient: { ...metadata, extra: 'x'.repeat(2048) } } })).toEqual({
      status: 'invalid',
    });
  });
  it('validates tokens, labels, names and timestamps', () => {
    expect(isPoClientToken('x'.repeat(64))).toBe(true);
    for (const value of ['', 'x'.repeat(65), 'bad/id', 'é']) expect(isPoClientToken(value)).toBe(false);
    expect(normalizeClientDeviceName('  My\n\u200b device  ')).toBe('My device');
    expect(normalizeClientDeviceName('🪷'.repeat(64))).toBe('🪷'.repeat(64));
    for (const change of [
      { deviceId: '' },
      { instanceId: '' },
      { deviceName: ' ' },
      { deviceName: 'x'.repeat(65) },
      { browser: 'x'.repeat(65) },
      { platform: '\nMac' },
      { clientKind: 'worker' },
      ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity].map((nameUpdatedAt) => ({ nameUpdatedAt })),
    ]) {
      expect(poClientMetadataFrom({ header: headerFor({ ...metadata, ...change }) })).toEqual({ status: 'invalid' });
    }
    expect(() => encodePoClientMetadata({ ...metadata, deviceId: '' })).toThrow();
  });
  it('labels devices from their user agent', () => {
    for (const [agent, label] of [
      ['Macintosh Chrome/1 Safari/1', 'Mac · Chrome'],
      ['Windows Edg/1 Chrome/1', 'Windows · Edge'],
      ['iPhone Safari/1', 'iPhone · Safari'],
      ['Android Firefox/1', 'Android · Firefox'],
      ['iPhone Edg/100 Safari/17', 'iPhone · Edge'],
      ['Macintosh Firefox/100', 'Mac · Firefox'],
      ['Android Chrome/100', 'Android · Chrome'],
      ['Safari/17', 'Safari'],
      ['mystery', 'paired device'],
      ['', 'paired device'],
    ])
      expect(deviceLabelFor(agent!)).toBe(label);
  });
});
