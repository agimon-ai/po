import { describe, expect, it, vi } from 'vitest';

import { cloudChatAcceptor, remoteProtocolAcceptor } from '../../src/builders/server/runtime';

describe('remoteProtocolAcceptor', () => {
  it('hands paired devices to the protocol host with their client metadata', () => {
    const acceptProtocol = vi.fn(() => true);
    const client = {
      version: 1,
      deviceId: 'device-a',
      deviceName: 'Phone',
      nameUpdatedAt: 1,
      clientKind: 'native',
    } as never;
    const link = {} as never;

    expect(remoteProtocolAcceptor(() => ({ acceptProtocol }))('/protocol', link, 'device-a', client)).toBe(true);
    expect(acceptProtocol).toHaveBeenCalledWith(
      '/protocol',
      link,
      {
        'x-po-api-caller-locality': 'remote',
        'x-po-api-caller-device-id': 'device-a',
        'x-po-api-caller-step-up': 'not-required',
      },
      client,
      undefined,
    );
    remoteProtocolAcceptor(() => ({ acceptProtocol }))('/protocol', link, 'device-a', undefined, undefined, 'key-a');
    expect(acceptProtocol).toHaveBeenLastCalledWith('/protocol', link, expect.anything(), undefined, 'paired-mobile');
  });

  it('carries the person of a team host device with the connection', () => {
    const acceptProtocol = vi.fn(() => true);
    const access = {
      access: 'member' as const,
      caller: { principal: { issuer: 'https://team.example', subject: 'ann' }, org: 'org', device: { keyId: 'key' } },
    };
    remoteProtocolAcceptor(() => ({ acceptProtocol }))('/protocol', {} as never, 'device-a', undefined, access);
    expect(acceptProtocol).toHaveBeenCalledWith(
      '/protocol',
      {},
      expect.objectContaining({
        'x-po-api-caller-access': 'member',
        'x-po-api-caller-federation': JSON.stringify(access.caller),
      }),
      undefined,
      undefined,
    );
  });

  it('refuses before the protocol host is listening', () => {
    expect(() => remoteProtocolAcceptor(() => undefined)('/protocol', {} as never, 'device-a')).toThrow(
      'The headless protocol listener is not ready.',
    );
  });
});

describe('cloudChatAcceptor', () => {
  const caller = {
    issuer: 'https://cloud.example',
    org: 'o',
    subject: 's',
    protocolVersion: 1,
    deviceAdmissionId: 'phone',
    grantEpoch: 'epoch',
    hostId: 'host',
    linkBinding: 'binding',
    enrollmentGeneration: '1',
  } as const;
  it.each(['/api/ws', '/api/workspaces/w1/sessions/s1/ws'])('forwards only the scoped admission on %s', (path) => {
    const acceptProtocol = vi.fn(() => true);
    const link = {} as never;
    expect(cloudChatAcceptor(() => ({ acceptProtocol }))(path, link, caller)).toBe(true);
    expect(acceptProtocol).toHaveBeenCalledWith(
      path,
      link,
      {
        'x-po-api-caller-locality': 'remote',
        'x-po-api-caller-device-id': 'phone',
        'x-po-api-caller-step-up': 'unavailable',
        'x-po-api-caller-access': 'member',
        'x-po-api-caller-account-relay': JSON.stringify(caller),
      },
      undefined,
    );
  });
  it('refuses before the protocol host is listening', () => {
    expect(() => cloudChatAcceptor(() => undefined)('/x', {} as never, caller)).toThrow('not ready');
  });
});
