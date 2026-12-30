import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { accountRelayAllows, accountRelayHttpRoute } from '../../src/exports/protocol';
import {
  poApiCallerFrom,
  PO_API_CALLER_FEDERATION_HEADER,
  poSessionStarterFrom,
  parsePoSessionStarter,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '../../src/schemas/packageApi';

describe('owned HTTP package authoring', () => {
  it('uses server plugins without poApi manifest declarations', () => {
    const repositoryRoot = new URL('../../../../../', import.meta.url);
    const packages = [
      'packages/cli/po-cli',
      ...['file-edit', 'log', 'mcp', 'prompt', 'runner'].map((name) => `packages/default/po-${name}`),
      'packages/foundations/po-author',
      ...['computer-use', 'plan', 'voice'].map((name) => `packages/modes/po-${name}`),
      'layers/automation/po-workflow',
      'layers/dev/po-git',
      'layers/agent/po-team',
    ];
    for (const directory of packages) {
      const manifest = JSON.parse(fs.readFileSync(new URL(`${directory}/package.json`, repositoryRoot), 'utf8'));
      expect(manifest.poApi, directory).toBeUndefined();
      expect(manifest.poServer, directory).toMatchObject({
        entry: directory === 'packages/cli/po-cli' ? './src/extensions/server.ts' : './generated/server.ts',
        dist: './dist/extensions/server.mjs',
      });
    }
  });
});

describe('trusted package API caller headers', () => {
  const caller = (locality?: string, deviceId?: string, stepUp?: string) => {
    const headers = new Headers();
    if (locality !== undefined) headers.set(PO_API_CALLER_LOCALITY_HEADER, locality);
    if (deviceId !== undefined) headers.set(PO_API_CALLER_DEVICE_ID_HEADER, deviceId);
    if (stepUp !== undefined) headers.set(PO_API_CALLER_STEP_UP_HEADER, stepUp);
    return poApiCallerFrom(headers);
  };

  it('keeps a verified org membership generation through starter storage', () => {
    const headers = new Headers({
      [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
      [PO_API_CALLER_DEVICE_ID_HEADER]: 'phone',
      [PO_API_CALLER_STEP_UP_HEADER]: 'verified',
    });
    for (const orgIncarnation of [0, -1, 1.5, '2', 2]) {
      headers.set(
        PO_API_CALLER_FEDERATION_HEADER,
        JSON.stringify({
          principal: { issuer: 'https://id.test', subject: 'a' },
          org: 'team',
          device: { keyId: 'phone' },
          orgIncarnation,
        }),
      );
      const starter = poSessionStarterFrom(poApiCallerFrom(headers));
      if (orgIncarnation === 2) expect(parsePoSessionStarter(starter)).toMatchObject({ incarnation: 2 });
      else expect(starter).toBeUndefined();
    }
  });

  it('parses every complete caller stamp', () => {
    expect(caller('local', undefined, 'not-required')).toEqual({ locality: 'local', stepUp: 'not-required' });
    for (const stepUp of ['not-required', 'verified', 'unavailable']) {
      expect(caller('remote', 'phone-1', stepUp)).toEqual({ locality: 'remote', deviceId: 'phone-1', stepUp });
    }
  });

  it('rejects partial, contradictory, and unknown stamps', () => {
    for (const stamp of [
      [] as string[],
      ['unknown'],
      ['local'],
      ['local', 'spoofed', 'not-required'],
      ['local', undefined, 'verified'],
      ['remote'],
      ['remote', ''],
      ['remote', 'phone-1'],
      ['remote', 'phone-1', 'unknown'],
    ]) {
      expect(caller(stamp[0], stamp[1], stamp[2])).toBeUndefined();
    }
  });
});

describe('account relay authority', () => {
  const principal = {
    protocolVersion: 1,
    issuer: 'https://cloud.example',
    subject: 'a',
    org: 'org',
    hostId: 'mac',
    deviceAdmissionId: 'phone',
    grantEpoch: '2',
    linkBinding: 'digest',
    enrollmentGeneration: '3',
  };
  const headers = new Headers({
    'x-po-api-caller-account-relay': JSON.stringify(principal),
    'x-po-api-caller-access': 'member',
    'x-po-api-caller-step-up': 'unavailable',
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': 'phone',
  });
  it('rejects contradictory or partial admission stamps', () => {
    expect(poApiCallerFrom(headers)?.accountRelay).toEqual(principal);
    for (const [key, value] of Object.entries({
      access: 'owner',
      locality: 'local',
      'step-up': 'verified',
      'device-id': 'other',
      federation: '{}',
    })) {
      const copy = new Headers(headers);
      copy.set(`x-po-api-caller-${key}`, value);
      expect(poApiCallerFrom(copy)).toBeUndefined();
    }
    for (const key of Object.keys(principal)) {
      const copy = new Headers(headers);
      copy.set('x-po-api-caller-account-relay', JSON.stringify({ ...principal, [key]: undefined }));
      expect(poApiCallerFrom(copy)).toBeUndefined();
    }
  });
  it('never grants by session alone or by workspace alone', () => {
    const scope = {
      view: true,
      send: false,
      start: true,
      reviewApprovals: false,
      workspaces: [{ workspaceId: 'launch', sessionIds: ['a'] }],
    };
    expect(accountRelayAllows(scope, 'view', 'launch', 'a')).toBe(true);
    expect(accountRelayAllows(scope, 'start', 'launch')).toBe(true);
    expect(accountRelayAllows(scope, 'view', 'launch', 'b')).toBe(false);
    expect(accountRelayAllows(scope, 'view', 'other', 'a')).toBe(false);
    expect(accountRelayAllows(scope, 'send', 'launch', 'a')).toBe(false);
    expect(accountRelayAllows(undefined, 'view', 'launch', 'a')).toBe(false);
  });
  it('denies unclassified paths and alternate encodings', () => {
    const path = '/api/workspaces/launch/sessions/a';
    expect(accountRelayHttpRoute('POST', path + '/submit')).toEqual({
      action: 'send',
      workspaceId: 'launch',
      sessionId: 'a',
    });
    expect(accountRelayHttpRoute('GET', path + '/recovery')).toEqual({
      action: 'send',
      workspaceId: 'launch',
      sessionId: 'a',
    });
    expect(accountRelayHttpRoute('POST', path + '/recovery')).toEqual({
      action: 'send',
      workspaceId: 'launch',
      sessionId: 'a',
    });
    for (const suffix of ['/access', '/plugins', '/login', '/../a', '%2fb', '/submit/', '/revive'])
      expect(accountRelayHttpRoute('GET', path + suffix)).toBeUndefined();
  });
});
