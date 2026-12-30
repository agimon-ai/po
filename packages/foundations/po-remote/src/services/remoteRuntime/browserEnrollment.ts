import type { FederationEnvelope } from '@agimon-ai/po-core';

type Proof = FederationEnvelope<'po/hub-enrollment/v1'>;
type Claim = FederationEnvelope<'po/hub-claim/v1'>;
interface Host {
  hostId: string;
  hostPublicKey: string;
  enrollmentGeneration: number;
}
interface Input {
  issuer: string;
  subject: string;
  deviceId: string;
  publicKey: string;
  confirmed: boolean;
  path: string;
  body?: { enrollment?: Proof; claim?: Claim };
}

/** Private presentation-broker channel. One owner ceremony, never a remote device session. */
export function createBrowserEnrollment(now: () => number) {
  let pending: { key: string; pairingId: string; pairedAt: number; signature?: string; claimed?: boolean } | undefined;
  return async (
    input: Input,
    host: Host,
    ports: {
      enrollAccount(id: string, proof: Proof): Promise<Proof | undefined>;
      claimAccount(claim: Claim): Promise<boolean>;
    },
  ) => {
    const { issuer, subject, deviceId, publicKey, confirmed, path, body } = input;
    if (
      confirmed !== true ||
      !subject ||
      !deviceId ||
      !publicKey ||
      !issuer.startsWith('https://') ||
      new URL(issuer).origin !== issuer
    )
      return;
    const key = JSON.stringify([issuer, subject, deviceId, publicKey, host]);
    if (path === '/api/remote/browser-start') {
      const pairing = { pairingId: crypto.randomUUID(), pairedAt: now() };
      pending = { key, ...pairing };
      return { host, pairing };
    }
    const attempt = pending;
    if (!attempt || attempt.key !== key || now() - attempt.pairedAt >= 60000) return;
    const proof = body?.enrollment;
    const claim = body?.claim;
    const p = proof?.payload ?? claim?.payload.enrollment.payload;
    if (
      !p ||
      p.issuer !== issuer ||
      p.subject !== subject ||
      p.deviceKeyId !== deviceId ||
      p.devicePublicKey !== publicKey ||
      p.pairingId !== attempt.pairingId ||
      p.pairedAt !== attempt.pairedAt ||
      p.issuedAt !== attempt.pairedAt ||
      (p.enrollmentGeneration ?? 1) !== host.enrollmentGeneration
    )
      return;
    if (path === '/api/remote/federation/enroll' && proof && !claim && !attempt.signature) {
      pending = undefined;
      const enrollment = await ports.enrollAccount(p.pairingId, proof);
      if (!enrollment) return;
      pending = { ...attempt, signature: enrollment.signature };
      return { enrollment };
    }
    if (
      path === '/api/remote/federation/claim' &&
      claim &&
      !proof &&
      attempt.signature &&
      claim.payload.enrollment.signature === attempt.signature &&
      Boolean(claim.payload.networkId) === Boolean(attempt.claimed)
    ) {
      pending = undefined;
      if (!(await ports.claimAccount(claim))) return;
      if (!attempt.claimed) pending = { ...attempt, claimed: true };
      return { claimed: true };
    }
    return undefined;
  };
}
