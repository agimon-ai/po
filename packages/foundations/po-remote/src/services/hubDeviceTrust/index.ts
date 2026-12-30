import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import { federationEnrollmentGeneration, type FederationEnvelope, type FederationPrincipal } from '@agimon-ai/po-core';
import type { HubDevicePin, HubTrustState } from '@agimon-ai/po-federation';
import {
  isFederationIssuerOrigin,
  verifyEnvelope,
  type FederationIssuerPin,
  type WebSecurityCryptoInput,
} from '@agimon-ai/po-web-security/deviceProof';

import { isP256PublicKey } from '../deviceTrust';

export interface HubDeviceTrustPorts {
  hostCrypto: PoHostCryptoService;
  crypto: WebSecurityCryptoInput;
  hostId: string;
  publicKey: string;
  now: () => number;
  /** Called only after a locally authorized claim/join. Must refuse redirects. */
  fetchIssuer?: (issuer: string) => Promise<FederationIssuerPin['jwks']>;
  store: { read(): HubTrustState; save(state: HubTrustState): boolean | Promise<boolean> };
  /** Verified current issuer authority, never a caller-supplied trust label or key. */
  accountDevice?: (
    person: FederationPrincipal,
    deviceKeyId: string,
  ) => Promise<
    | {
        publicKey: string;
        trust: 'tofu' | 'approved' | 'hub' | 'recovered' | 'org-admin';
        revoked: boolean;
        revocationEpoch: number;
        recoveredAt?: number;
      }
    | undefined
  >;
}

const samePerson = (a: FederationPrincipal, b: FederationPrincipal) => a.issuer === b.issuer && a.subject === b.subject;

/** Hub-local account pins are independent of issuer enrollment and host-scoped reconnect keys. */
export function createHubDeviceTrust(ports: HubDeviceTrustPorts) {
  // One mutation queue protects replay admission and pin/owner writes across awaited issuer lookups.
  let queue: Promise<unknown> = Promise.resolve();
  function mutate(work: (state: HubTrustState) => Promise<boolean>) {
    const result = queue.then(async () => {
      const state = ports.store.read();
      if (state.hostId && (state.hostId !== ports.hostId || state.publicKey !== ports.publicKey)) return false;
      state.hostId = ports.hostId;
      state.publicKey = ports.publicKey;
      if (!(await work(state))) return false;
      return ports.store.save(state);
    });
    queue = result.catch(() => false);
    return result;
  }
  function pin(state: HubTrustState, person: FederationPrincipal, deviceKeyId: string) {
    return state.pins.find((p) => p.deviceKeyId === deviceKeyId && samePerson(p.person, person));
  }
  function validPerson(person: FederationPrincipal) {
    return (
      typeof person?.issuer === 'string' && !!person.issuer && typeof person.subject === 'string' && !!person.subject
    );
  }
  function validEnrollment(envelope: FederationEnvelope<'po/hub-enrollment/v1'>) {
    const e = envelope?.payload;
    return (
      e &&
      validPerson(e) &&
      e.hostId === ports.hostId &&
      e.hostPublicKey === ports.publicKey &&
      !!federationEnrollmentGeneration(e.enrollmentGeneration) &&
      !(ports.store.read().removedEnrollments ?? []).some(
        (row) => samePerson(row, e) && federationEnrollmentGeneration(e.enrollmentGeneration) <= row.generation,
      ) &&
      typeof e.deviceKeyId === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(e.deviceKeyId) &&
      isP256PublicKey(ports.hostCrypto, e.devicePublicKey) &&
      typeof e.pairingId === 'string' &&
      !!e.pairingId &&
      Number.isSafeInteger(e.pairedAt) &&
      e.pairedAt >= e.issuedAt &&
      e.pairedAt <= e.expiresAt &&
      e.pairedAt <= ports.now() + 30_000 &&
      verifyEnvelope(ports.publicKey, 'po/hub-enrollment/v1', envelope, ports.now(), ports.crypto)
    );
  }
  function addPin(state: HubTrustState, value: HubDevicePin) {
    const held = pin(state, value.person, value.deviceKeyId);
    if (held && held.publicKey !== value.publicKey) return false;
    if (!held) state.pins.push(value);
    else if (value.source === 'qr') {
      held.source = 'qr';
      held.pairingId = value.pairingId;
      held.revocationEpoch = value.revocationEpoch;
      if (value.trustedDeviceId) held.trustedDeviceId = value.trustedDeviceId;
      else delete held.trustedDeviceId;
    }
    return true;
  }
  async function currentDevice(person: FederationPrincipal, deviceKeyId: string) {
    const device = await ports.accountDevice?.(person, deviceKeyId);
    return device &&
      !device.revoked &&
      device.trust !== 'org-admin' &&
      Number.isSafeInteger(device.revocationEpoch) &&
      device.revocationEpoch >= 0
      ? device
      : undefined;
  }
  async function usablePin(state: HubTrustState, person: FederationPrincipal, deviceKeyId: string) {
    const held = pin(state, person, deviceKeyId);
    const authority = await currentDevice(person, deviceKeyId);
    if (!held || !authority || authority.publicKey !== held.publicKey) return undefined;
    if (authority.trust === 'recovered' && (held.source !== 'qr' || held.revocationEpoch !== authority.revocationEpoch))
      return undefined;
    return held;
  }
  return {
    /** Called by a locally authorized network join, never by an unauthenticated request. */
    pinIssuer(issuer: string) {
      return mutate(async (state) => {
        if (!isFederationIssuerOrigin(issuer) || !ports.fetchIssuer) return false;
        const jwks = await ports.fetchIssuer(issuer);
        state.issuers = [
          ...(state.issuers ?? []).filter((pin) => pin.issuer !== issuer),
          { issuer, jwks, fetchedAt: ports.now() },
        ];
        return true;
      });
    },
    issuer(issuer: string) {
      return ports.store.read().issuers?.find((pin) => pin.issuer === issuer);
    },
    saveIssuer(value: FederationIssuerPin) {
      return mutate(async (state) => {
        if (!state.issuers?.some((pin) => pin.issuer === value.issuer)) return false;
        state.issuers = state.issuers.map((pin) => (pin.issuer === value.issuer ? { ...pin, ...value } : pin));
        return true;
      });
    },
    pinnedDevice(person: FederationPrincipal, deviceKeyId: string) {
      const state = ports.store.read();
      if (state.hostId !== ports.hostId || state.publicKey !== ports.publicKey) return undefined;
      return pin(state, person, deviceKeyId);
    },
    owner: () => {
      const state = ports.store.read();
      return state.hostId === ports.hostId && state.publicKey === ports.publicKey ? state.owner : undefined;
    },
    /** Every owner-level federation route must check this after verifying C1/C3 and current authority. */
    async canControl(person: FederationPrincipal, deviceKeyId: string): Promise<boolean> {
      const state = ports.store.read();
      return (
        state.hostId === ports.hostId &&
        state.publicKey === ports.publicKey &&
        !!state.owner &&
        samePerson(state.owner, person) &&
        !!(await usablePin(state, person, deviceKeyId))
      );
    },
    bindAccountDevice(pairingId: string, trustedDeviceId: string) {
      return mutate(async (state) => {
        const pins = state.pins.filter((pin) => pin.source === 'qr' && pin.pairingId === pairingId);
        if (pins.some((pin) => pin.trustedDeviceId && pin.trustedDeviceId !== trustedDeviceId)) return false;
        for (const pin of pins) pin.trustedDeviceId = trustedDeviceId;
        return true;
      });
    },
    async canUnlink(deviceId: string): Promise<boolean> {
      const state = ports.store.read();
      const owner = state.owner ?? state.unlinkedOwner;
      if (!owner) return false;
      const held = state.pins.find(
        (pin) => (pin.pairingId === deviceId || pin.trustedDeviceId === deviceId) && samePerson(pin.person, owner),
      );
      return !!held && !!(await usablePin(state, owner, held.deviceKeyId));
    },
    /** Only a fresh local QR ceremony can produce the pinned host's signed attestation. */
    pinFromQr(enrollment: FederationEnvelope<'po/hub-enrollment/v1'>, trustedDeviceId?: string) {
      return mutate(async (state) => {
        if (
          !validEnrollment(enrollment) ||
          state.usedProofs.includes(enrollment.signature) ||
          state.usedProofs.includes(`qr:${enrollment.payload.pairingId}`)
        )
          return false;
        const e = enrollment.payload;
        const authority = await currentDevice(e, e.deviceKeyId);
        if (
          authority &&
          (authority.publicKey !== e.devicePublicKey ||
            (authority.recoveredAt !== undefined && e.pairedAt < authority.recoveredAt))
        )
          return false;
        if (
          !addPin(state, {
            person: { issuer: e.issuer, subject: e.subject },
            deviceKeyId: e.deviceKeyId,
            publicKey: e.devicePublicKey,
            revocationEpoch: authority?.revocationEpoch ?? 0,
            source: 'qr',
            pairingId: e.pairingId,
            ...(trustedDeviceId ? { trustedDeviceId } : {}),
          })
        )
          return false;
        state.usedProofs.push(enrollment.signature, `qr:${e.pairingId}`);
        return true;
      });
    },
    approve(approval: FederationEnvelope<'po/device-approval/v1'>) {
      return mutate(async (state) => {
        const a = approval?.payload;
        if (
          !a ||
          !validPerson(a) ||
          state.usedProofs.includes(approval.signature) ||
          typeof a.networkId !== 'string' ||
          !a.networkId ||
          typeof a.newDeviceKeyId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(a.newDeviceKeyId)
        )
          return false;
        const approver = await usablePin(state, a, a.approverDeviceKeyId);
        if (
          !approver ||
          !verifyEnvelope(approver.publicKey, 'po/device-approval/v1', approval, ports.now(), ports.crypto)
        )
          return false;
        const authority = await currentDevice(a, a.newDeviceKeyId);
        // Recovery and admin assistance never silently acquire local owner-level authority.
        if (
          !authority ||
          authority.revoked ||
          authority.publicKey !== a.newDeviceKey ||
          authority.trust === 'recovered' ||
          authority.trust === 'org-admin'
        )
          return false;
        if (
          !addPin(state, {
            person: { issuer: a.issuer, subject: a.subject },
            deviceKeyId: a.newDeviceKeyId,
            publicKey: a.newDeviceKey,
            revocationEpoch: authority.revocationEpoch,
            source: 'approval',
          })
        )
          return false;
        state.usedProofs.push(approval.signature);
        return true;
      });
    },
    claim(claim: FederationEnvelope<'po/hub-claim/v1'>) {
      return mutate(async (state) => {
        const c = claim?.payload;
        if (
          !c ||
          !validPerson(c) ||
          c.hostId !== ports.hostId ||
          c.hostPublicKey !== ports.publicKey ||
          (c.networkId !== undefined && (typeof c.networkId !== 'string' || !c.networkId)) ||
          state.usedProofs.includes(claim.signature) ||
          (state.owner &&
            federationEnrollmentGeneration(c.enrollmentGeneration) !==
              federationEnrollmentGeneration(state.enrollmentGeneration))
        )
          return false;
        const signer = await usablePin(state, c, c.deviceKeyId);
        const e = c.enrollment?.payload;
        if (
          !signer ||
          !e ||
          !samePerson(c, e) ||
          e.deviceKeyId !== c.deviceKeyId ||
          federationEnrollmentGeneration(c.enrollmentGeneration) !==
            federationEnrollmentGeneration(e.enrollmentGeneration) ||
          e.devicePublicKey !== signer.publicKey ||
          !validEnrollment(c.enrollment) ||
          !verifyEnvelope(signer.publicKey, 'po/hub-claim/v1', claim, ports.now(), ports.crypto) ||
          (state.owner && !samePerson(state.owner, c))
        )
          return false;
        if (!ports.fetchIssuer) return false;
        {
          if (!isFederationIssuerOrigin(c.issuer)) return false;
          const jwks = await ports.fetchIssuer(c.issuer);
          state.issuers = [
            ...(state.issuers ?? []).filter((pin) => pin.issuer !== c.issuer),
            { issuer: c.issuer, jwks, fetchedAt: ports.now() },
          ];
        }
        state.owner = { issuer: c.issuer, subject: c.subject };
        state.ownerNetworkId = c.networkId;
        state.enrollmentGeneration = federationEnrollmentGeneration(c.enrollmentGeneration);
        delete state.unlinkedOwner;
        state.usedProofs.push(claim.signature);
        return true;
      });
    },
  };
}

/** Called only by the sealed QR-only route, before host-scoped reconnect registration. */
export function createHubQrEnrollment(ports: {
  hostCrypto: PoHostCryptoService;
  crypto: WebSecurityCryptoInput;
  hostId: string;
  publicKey: string;
  now(): number;
  trust: ReturnType<typeof createHubDeviceTrust>;
  sign(payload: import('@agimon-ai/po-core').FederationHubEnrollment): FederationEnvelope<'po/hub-enrollment/v1'>;
}) {
  return async (pairingId: string, proof: FederationEnvelope<'po/hub-enrollment/v1'>, trustedDeviceId?: string) => {
    const p = proof?.payload;
    if (
      !p ||
      p.pairingId !== pairingId ||
      p.hostId !== ports.hostId ||
      p.hostPublicKey !== ports.publicKey ||
      p.expiresAt - p.issuedAt > 60_000 ||
      !isP256PublicKey(ports.hostCrypto, p.devicePublicKey) ||
      !verifyEnvelope(p.devicePublicKey, 'po/hub-enrollment/v1', proof, ports.now(), ports.crypto)
    )
      return undefined;
    const enrollment = ports.sign(p);
    return (await ports.trust.pinFromQr(enrollment, trustedDeviceId)) ? enrollment : undefined;
  };
}
