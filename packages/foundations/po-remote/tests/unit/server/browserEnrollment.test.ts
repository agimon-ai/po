import type { FederationEnvelope } from '@agimon-ai/po-core';
import { it, expect, vi } from 'vitest';

import { createBrowserEnrollment } from '../../../src/services/remoteRuntime/browserEnrollment';
it('binds fresh single-use enrollment to the owner, host generation and device; requires both signed claims in order', async () => {
  let now = 1000;
  const step = createBrowserEnrollment(() => now);
  const host = { hostId: 'local', hostPublicKey: 'host', enrollmentGeneration: 2 };
  const input = {
    issuer: 'https://cloud.example',
    subject: 'owner',
    deviceId: 'key',
    publicKey: 'device',
    confirmed: true,
    path: '/api/remote/browser-start',
  };
  const ports = {
    enrollAccount: vi.fn(async (_id: string, proof: FederationEnvelope<'po/hub-enrollment/v1'>) => ({
      ...proof,
      signature: 'host-sig',
    })),
    claimAccount: vi.fn(async () => true),
  };
  const begin = async () => {
    const answer = await step(input, host, ports);
    if (!answer?.pairing) throw new Error();
    return answer.pairing;
  };
  const proof = (pairing: Awaited<ReturnType<typeof begin>>) => ({
    tag: 'po/hub-enrollment/v1' as const,
    signature: 'device-sig',
    payload: {
      ...host,
      ...pairing,
      issuer: input.issuer,
      subject: input.subject,
      issuedAt: pairing.pairedAt,
      expiresAt: pairing.pairedAt + 60000,
      deviceKeyId: input.deviceId,
      devicePublicKey: input.publicKey,
    },
  });
  const enroll = { ...input, path: '/api/remote/federation/enroll', body: { enrollment: proof(await begin()) } };
  now += 61000;
  expect(await step(enroll, host, ports)).toBeUndefined();
  enroll.body.enrollment = proof(await begin());
  for (const change of [
    { subject: 'other' },
    { issuer: 'https://other.test' },
    { confirmed: false },
    { publicKey: 'other' },
  ])
    expect(await step({ ...enroll, ...change }, host, ports)).toBeUndefined();
  expect(ports.enrollAccount).not.toHaveBeenCalled();
  const enrollment = (await step(enroll, host, ports))?.enrollment;
  if (!enrollment) throw new Error();
  expect(await step(enroll, host, ports)).toBeUndefined();
  const claim = (networkId?: string) =>
    step(
      {
        ...input,
        path: '/api/remote/federation/claim',
        body: {
          claim: {
            tag: 'po/hub-claim/v1',
            signature: 'signed',
            payload: { ...enrollment.payload, enrollment, networkId },
          },
        },
      },
      host,
      ports,
    );
  expect(await claim('net')).toBeUndefined();
  expect(await claim()).toEqual({ claimed: true });
  expect(await claim()).toBeUndefined();
  expect(await claim('net')).toEqual({ claimed: true });
  expect(await claim('net')).toBeUndefined();
});
