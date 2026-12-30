import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createPrivateRelayLink,
  CLOUD_CALLER_HEADER,
  createPrivateRelayOptions,
  privateRelayConfiguration,
} from '../../src/builders/server/privateRelay';
import type {
  PrivateRelayCarrier,
  PrivateRelayCarrierPorts,
  PrivateRelayClient,
} from '../../src/builders/server/privateRelayCarrier';
import { createPrivateRelayGrant } from '../../src/builders/server/privateRelayGrant';

const reviewed = {
  view: true,
  start: true,
  send: false,
  reviewApprovals: false,
  workspaces: [{ workspaceId: 'w', sessionIds: ['s'] }],
};
const CAPABILITY = 'a'.repeat(43);
const configuration = {
  origin: 'https://cloud.example.com',
  org: 'org-1',
  host: 'host-1',
  capability: CAPABILITY,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('private relay configuration', () => {
  it('is off unless the operator names it, and then needs every name', () => {
    expect(privateRelayConfiguration({})).toBeUndefined();
    for (const partial of [
      { PO_PRIVATE_RELAY_ORIGIN: 'https://cloud.example.com' },
      { PO_PRIVATE_RELAY_ORG: 'org-1' },
      {
        PO_PRIVATE_RELAY_ORIGIN: 'https://cloud.example.com',
        PO_PRIVATE_RELAY_ORG: 'org-1',
      },
      {
        PO_PRIVATE_RELAY_ORIGIN: ' ',
        PO_PRIVATE_RELAY_ORG: 'org-1',
        PO_PRIVATE_RELAY_HOST: 'host-1',
        PO_PRIVATE_RELAY_CAPABILITY: CAPABILITY,
      },
      {
        PO_PRIVATE_RELAY_ORIGIN: 'https://cloud.example.com',
        PO_PRIVATE_RELAY_ORG: 'org-1',
        PO_PRIVATE_RELAY_HOST: 'host-1',
      },
    ])
      expect(() => privateRelayConfiguration(partial)).toThrow('requires');
  });

  it('accepts a bare https origin only', () => {
    expect(
      privateRelayConfiguration({
        PO_PRIVATE_RELAY_ORIGIN: ' https://cloud.example.com ',
        PO_PRIVATE_RELAY_ORG: 'org-1',
        PO_PRIVATE_RELAY_HOST: 'host-1',
        PO_PRIVATE_RELAY_CAPABILITY: CAPABILITY,
      }),
    ).toEqual(configuration);
    for (const origin of [
      'http://cloud.example.com',
      'https://cloud.example.com/relay',
      'https://u:p@cloud.example.com',
    ])
      expect(() =>
        privateRelayConfiguration({
          PO_PRIVATE_RELAY_ORIGIN: origin,
          PO_PRIVATE_RELAY_ORG: 'org-1',
          PO_PRIVATE_RELAY_HOST: 'host-1',
          PO_PRIVATE_RELAY_CAPABILITY: CAPABILITY,
        }),
      ).toThrow();
  });
});

function harness(ready: () => boolean = () => true) {
  const carrierPorts: PrivateRelayCarrierPorts[] = [];
  const close = vi.fn();
  const connect = vi.fn((ports: PrivateRelayCarrierPorts): PrivateRelayCarrier => {
    carrierPorts.push(ports);
    return { alive: () => true, ready, close };
  });
  const peer = { receive: vi.fn(), dispose: vi.fn() };
  const servePeer = vi.fn(() => peer);
  const request = new Request('https://cloud.example.com/api/health');
  const fetchPrivateRelay = vi.fn(async () => new Response('ok'));
  const attest = vi.fn(() => 'signature');
  const enrolled = vi.fn(
    async () => ({ networkId: 'org-1', hostId: 'host-1' }) as { networkId: string; hostId: string } | undefined,
  );
  const options = createPrivateRelayOptions({
    configuration,
    enrolled,
    attest,
    fetch: fetchPrivateRelay,
    onNotice: vi.fn(),
    connect,
    servePeer,
  });
  return {
    options,
    carrierPorts,
    close,
    connect,
    peer,
    servePeer,
    request,
    fetchPrivateRelay,
    attest,
    enrolled,
  };
}

describe('private relay options', () => {
  it('names the broker route and mints one join capability the QR can carry', () => {
    const { options } = harness();
    expect(options.origin).toBe('https://cloud.example.com');
    expect(options.pairingRoute).toBe('/api/private-relay/org-1/host-1');
    expect(options.capability).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(options.capability).toBe(CAPABILITY);
  });

  it('opens nothing until remote access is enabled, then dials as the enrolled host', async () => {
    const { options, connect, carrierPorts, close } = harness();
    expect(connect).not.toHaveBeenCalled();
    const handle = await options.open();
    expect(connect).toHaveBeenCalledOnce();
    expect(carrierPorts[0]).toMatchObject({
      ...configuration,
      capability: options.capability,
    });
    await handle.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it('wires each stream to the end-to-end peer, naming the route and the authorized fetch', async () => {
    const { options, carrierPorts, servePeer, peer, request, fetchPrivateRelay, attest } = harness();
    await options.open();
    const client: PrivateRelayClient = { id: 9, send: vi.fn(), close: vi.fn() };
    expect(carrierPorts[0]!.serve(client)).toBe(peer);
    const peerOptions = (
      servePeer.mock.calls[0] as unknown as [
        Parameters<typeof import('@agimon-ai/po-web-security/node').servePrivateRelayPeer>[0],
      ]
    )[0];
    expect(peerOptions).toMatchObject({
      origin: configuration.origin,
      route: options.pairingRoute,
    });
    peerOptions.send(Uint8Array.of(1, 2));
    peerOptions.close();
    expect(client.send).toHaveBeenCalledWith(Uint8Array.of(1, 2));
    expect(client.close).toHaveBeenCalledOnce();
    expect(await (await peerOptions.fetch(request)).text()).toBe('ok');
    expect(fetchPrivateRelay).toHaveBeenCalledWith(request);
    expect(peerOptions.attest('po/private-relay-channel/v1', ['a'])).toBe('signature');
    expect(carrierPorts[0]!.attest('po/private-relay-host/v1', ['b'])).toBe('signature');
    expect(attest).toHaveBeenCalledTimes(2);
  });

  describe('Cloud streams', () => {
    const caller = {
      issuer: 'https://cloud.example.com',
      org: 'org-1',
      hostId: 'host-1',
      subject: 'linker-1',
      protocolVersion: 1,
      linkBinding: 'a'.repeat(64),
      grantEpoch: '1',
      deviceAdmissionId: 'phone',
      enrollmentGeneration: '5',
    };
    async function stream(source: 'cloud' | undefined, subject: string | null = 'linker-1') {
      const fetchCloud = vi.fn(async (_request: Request, _caller: unknown) => new Response('cloud'));
      const fetch = vi.fn(async () => new Response('ordinary'));
      const servePeer = vi.fn(() => ({ receive: vi.fn(), dispose: vi.fn() }));
      const carrierPorts: PrivateRelayCarrierPorts[] = [];
      const grant = await createPrivateRelayGrant(
        { now: () => 1, saveGrant: async () => {} },
        () => caller.linkBinding,
        () => ({ ...configuration, subject: caller.subject }),
      );
      await grant.confirm(caller.linkBinding, '0', reviewed);
      await grant.attach('5', () => true);
      const options = createPrivateRelayOptions({
        configuration,
        grant,
        ...(subject === null ? {} : { subject }),
        fetchCloud,
        enrolled: async () => ({ networkId: 'org-1', hostId: 'host-1' }),
        attest: () => 'signature',
        fetch,
        onNotice: vi.fn(),
        connect: (ports) => {
          carrierPorts.push(ports);
          return { alive: () => true, ready: () => true, close: vi.fn() };
        },
        servePeer,
      });
      await options.open();
      const client: PrivateRelayClient = {
        id: 1,
        ...(source ? { source } : {}),
        send: vi.fn(),
        close: vi.fn(),
      };
      const serve = () => carrierPorts[0]!.serve(client);
      const peerFetch = () =>
        (servePeer.mock.calls[0] as unknown as [{ fetch: (request: Request) => Promise<Response> }])[0].fetch;
      return { serve, peerFetch, fetchCloud, fetch };
    }
    const call = (named?: object) =>
      new Request('https://cloud.example.com/api/workspaces', {
        headers: named === undefined ? {} : { [CLOUD_CALLER_HEADER]: JSON.stringify(named) },
      });

    it('hands a matching caller of a tagged stream to the Cloud authorization, and refuses a second request on the stream', async () => {
      const { serve, peerFetch, fetchCloud, fetch } = await stream('cloud');
      serve();
      expect(await (await peerFetch()(call(caller))).text()).toBe('cloud');
      expect((await peerFetch()(call(caller))).status).toBe(403);
      expect(fetchCloud).toHaveBeenCalledOnce();
      expect(fetchCloud.mock.calls[0]![1]).toEqual(caller);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('lets only the first request reach forwarding, however its body completes', async () => {
      const { serve, peerFetch, fetchCloud } = await stream('cloud');
      serve();
      let release!: () => void;
      fetchCloud.mockImplementationOnce(
        () => new Promise<Response>((resolve) => (release = () => resolve(new Response('late')))),
      );
      const first = peerFetch()(call(caller));
      const second = peerFetch()(call(caller));
      expect((await second).status).toBe(403);
      release();
      expect(await (await first).text()).toBe('late');
      expect(fetchCloud).toHaveBeenCalledOnce();
    });

    it.each([
      ['another linker', { ...caller, subject: 'someone-else' }],
      ['another org', { ...caller, org: 'org-2' }],
      ['another host', { ...caller, hostId: 'host-2' }],
      ['legacy', { issuer: caller.issuer, subject: caller.subject, host: caller.hostId, org: caller.org }],
      ['stale generation', { ...caller, enrollmentGeneration: '4' }],
      ['stale grant', { ...caller, grantEpoch: '0' }],
      ['another binding', { ...caller, linkBinding: 'b'.repeat(64) }],
      ['another version', { ...caller, protocolVersion: 2 }],
      ['another issuer', { ...caller, issuer: 'https://evil.example.com' }],
      ['a missing claim', undefined],
    ])('refuses %s on a tagged stream', async (_name, named) => {
      const { serve, peerFetch, fetchCloud } = await stream('cloud');
      serve();
      expect((await peerFetch()(call(named))).status).toBe(403);
      expect(fetchCloud).not.toHaveBeenCalled();
    });

    it('refuses a tagged stream when there is no saved Cloud link', async () => {
      const { serve } = await stream('cloud', null);
      expect(serve).toThrow();
    });

    it('refuses Cloud provenance on an ordinary stream and never reads it from the request', async () => {
      const { serve, peerFetch, fetchCloud, fetch } = await stream(undefined);
      serve();
      expect((await peerFetch()(call(caller))).status).toBe(403);
      expect(await (await peerFetch()(call())).text()).toBe('ordinary');
      expect(fetchCloud).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
    });
  });

  it('refuses to dial when this computer is not the enrolled host it was told to be', async () => {
    const { options, connect, enrolled } = harness();
    enrolled.mockResolvedValueOnce(undefined);
    await expect(options.open()).rejects.toThrow('enrolled in a team first');
    enrolled.mockResolvedValueOnce({ networkId: 'org-2', hostId: 'host-1' });
    await expect(options.open()).rejects.toThrow('enrolled as team org-2 and host host-1');
    enrolled.mockResolvedValueOnce({ networkId: 'org-1', hostId: 'host-9' });
    await expect(options.open()).rejects.toThrow('enrolled as team org-1 and host host-9');
    expect(connect).not.toHaveBeenCalled();
  });

  it('waits for the broker to admit it, and reports a refusal instead of waiting forever', async () => {
    vi.useFakeTimers();
    let admitted = false;
    const patient = harness(() => admitted);
    const opening = patient.options.open();
    await vi.advanceTimersByTimeAsync(500);
    admitted = true;
    await vi.advanceTimersByTimeAsync(200);
    await expect(opening).resolves.toBeDefined();
    expect(patient.close).not.toHaveBeenCalled();

    const refused = harness(() => false);
    const failing = refused.options.open();
    const outcome = expect(failing).rejects.toThrow('did not admit');
    await vi.advanceTimersByTimeAsync(16_000);
    await outcome;
    expect(refused.close).toHaveBeenCalledOnce();
  });
});

describe('local Po Cloud link', () => {
  it('keeps the device code out of the browser and saves the broker join capability only after approval', async () => {
    const origin = configuration.origin;
    const deviceCode = 'D'.repeat(40);
    const userCode = 'WXYZ2345';
    const approvalUrl = `${origin}/api/owner/device?user_code=${userCode}`;
    let hostId: string | undefined;
    let approved = false;
    const fetchLink = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.credentials).toBe('omit');
      expect(init?.redirect).toBe('error');
      if (typeof url !== 'string' || typeof init?.body !== 'string') throw new Error('Expected a JSON link request');
      if (url === `${origin}/api/auth/device/code`) {
        const body = JSON.parse(init.body) as {
          client_id: string;
          hostId: string;
          publicKey: string;
        };
        expect(body).toMatchObject({
          client_id: 'po-relay-host',
          publicKey: 'test-signer',
          label: 'Po computer',
        });
        hostId = body.hostId;
        return Response.json({
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${origin}/api/owner/device`,
          verification_uri_complete: approvalUrl,
          expires_in: 1800,
          interval: 5,
        });
      }
      expect(url).toBe(`${origin}/api/auth/private-relay/link/finish`);
      expect(JSON.parse(init.body)).toEqual({
        device_code: deviceCode,
        signature: 'signature',
      });
      return approved
        ? Response.json({ org: 'org-1', hostId, subject: 'alice' })
        : Response.json({ error: 'authorization_pending', error_description: 'pending' }, { status: 400 });
    });
    const sign = vi.fn(() => 'signature');
    const save = vi.fn<Parameters<typeof createPrivateRelayLink>[0]['save']>(async () => {});
    const carrier = vi.fn(() => harness().options);
    const remove = vi.fn(async () => {});
    const signer = vi.fn(() => 'test-signer');
    const service = await createPrivateRelayLink({
      remove,
      saveGrant: async () => {},
      fetch: fetchLink,
      publicKey: signer,
      sign,
      load: async () => undefined,
      save,
      carrier,
      now: () => 100,
    });
    await expect(service.start('http://cloud.example.com')).rejects.toThrow('HTTPS');
    expect(fetchLink).not.toHaveBeenCalled();
    expect(service.carrier).toThrow('Link this computer');
    expect(await service.start(origin)).toEqual({
      url: approvalUrl,
      userCode,
      expiresAt: 100 + 1_800_000,
    });
    expect(await service.finish()).toBe('pending');
    expect(save).not.toHaveBeenCalled();
    approved = true;
    expect(await service.finish()).toBe('linked');
    expect(sign).toHaveBeenCalledWith([origin, deviceCode]);
    expect(service.state()).toEqual({ linked: true, origin, org: 'org-1', host: hostId, subject: 'alice' });
    expect(service.verifiedReview()).toEqual({ account: 'alice', team: 'org-1', computer: hostId });
    signer.mockReturnValueOnce('other-key');
    expect(service.verifiedReview()).toBeUndefined();
    const relink = service.start(origin);
    expect(service.verifiedReview()).toBeUndefined();
    await relink;
    expect(service.verifiedReview()).toBeUndefined();
    expect(service.carrier).toThrow('Review');
    await service.grant.confirm(service.binding()!, '0', reviewed);
    service.carrier();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      origin,
      org: 'org-1',
      host: hostId,
      subject: 'alice',
      capability: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
    });
    expect(carrier).toHaveBeenCalledWith(save.mock.calls[0]?.[0], service.grant);
    await service.unlink();
    expect(remove).toHaveBeenCalledOnce();
    expect(service.binding()).toBeUndefined();
    expect(service.state()).toEqual({ linked: false });
    expect(service.carrier).toThrow('Link this computer');
  });

  it('uses the supplied hostname and rejects an approval expiring during redemption', async () => {
    let now = 0;
    let hostId = '';
    const save = vi.fn(async () => {});
    const service = await createPrivateRelayLink({
      now: () => now,
      hostname: 'Studio-Mac.local',
      fetch: async (_, init) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON link request');
        const body = JSON.parse(init.body) as { label?: string; hostId: string };
        if (body.hostId) {
          expect(body.label).toBe('Studio-Mac');
          hostId = body.hostId;
          return Response.json({
            device_code: 'D'.repeat(40),
            user_code: 'WXYZ2345',
            verification_uri_complete: configuration.origin + '/api/owner/device?user_code=WXYZ2345',
            expires_in: 5,
          });
        }
        now = 5000;
        return Response.json({ org: 'org-1', hostId, subject: 'alice' });
      },
      publicKey: () => 'test-signer',
      sign: () => 'signature',
      load: async () => undefined,
      save,
      carrier: () => harness().options,
    });
    await service.start(configuration.origin);
    await expect(service.finish()).rejects.toThrow('stale');
    expect(save).not.toHaveBeenCalled();
    expect(service.state()).toEqual({ linked: false });
  });

  it('ends the link when Po Cloud denies or expires the code', async () => {
    const origin = configuration.origin;
    const userCode = 'WXYZ2345';
    const fetchLink = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url.endsWith('/device/code')
        ? Response.json({
            device_code: 'D'.repeat(40),
            user_code: userCode,
            verification_uri_complete: `${origin}/api/owner/device?user_code=${userCode}`,
            expires_in: 1800,
          })
        : Response.json({ error: 'access_denied', error_description: 'denied' }, { status: 400 });
    });
    const service = await createPrivateRelayLink({
      fetch: fetchLink,
      publicKey: () => 'test-signer',
      sign: () => 'signature',
      load: async () => undefined,
      save: async () => {},
      carrier: () => harness().options,
    });
    await service.start(origin);
    await expect(service.finish()).rejects.toThrow('did not approve');
    await expect(service.finish()).rejects.toThrow('Start a new Po Cloud link');
  });

  it('refuses an approval address that does not show the code the computer asked for', async () => {
    const origin = configuration.origin;
    const service = await createPrivateRelayLink({
      fetch: async () =>
        Response.json({
          device_code: 'D'.repeat(40),
          user_code: 'WXYZ2345',
          verification_uri_complete: `${origin}/api/owner/device?user_code=OTHER234`,
          expires_in: 1800,
        }),
      publicKey: () => 'test-signer',
      sign: () => 'signature',
      load: async () => undefined,
      save: async () => {},
      carrier: () => harness().options,
    });
    await expect(service.start(origin)).rejects.toThrow('unexpected approval address');
  });

  it('names a saved link by Cloud, team, host, account and capability, so any relink is a different link', async () => {
    const linkOf = async (saved: unknown) =>
      (
        await createPrivateRelayLink({
          fetch: async () => Response.json({}),
          publicKey: () => 'test-signer',
          sign: () => 'signature',
          load: async () => saved,
          save: async () => {},
          carrier: () => harness().options,
        })
      ).binding();
    const ada = await linkOf({ ...configuration, subject: 'ada' });
    expect(await linkOf(undefined)).toBeUndefined();
    expect(ada).toMatch(/^[0-9a-f]{64}$/u);
    expect(ada).not.toContain(configuration.capability);
    expect(await linkOf({ ...configuration, subject: 'ada' })).toBe(ada);
    // Unlinking and linking again makes a new capability: even for the same account, a kept relay does not return.
    expect(await linkOf({ ...configuration, capability: 'B'.repeat(43), subject: 'ada' })).not.toBe(ada);
    expect(await linkOf({ ...configuration, subject: 'bob' })).not.toBe(ada);
  });
});
