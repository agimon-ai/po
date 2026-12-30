import {
  identityProofFields,
  type DeviceEnrollmentResponse,
  type FederationDeviceApproval,
  type FederationEnvelope,
  type FederationGrant,
  type FederationPrincipal,
  type FederationRequest,
  type IdentityDeviceStatus,
  type IdentityProof,
} from '@agimon-ai/po-core/native';
import {
  attestationBytes,
  FEDERATION_FRESHNESS,
  federationEnvelopeFields,
  validOrgClaims,
  type FederationOrgClaims,
  verifyAttestation,
} from '@agimon-ai/po-web-security/browser';

export interface AccountKeyPort {
  generateKey(
    alias: string,
    options: { requireBiometrics: boolean },
  ): Promise<{ publicKey: string; assurance: 'hardware' | 'software' }>;
  getPublicKey(alias: string): Promise<{ publicKey: string; assurance: 'hardware' | 'software' }>;
  sign(alias: string, bytes: Uint8Array): Promise<string>;
  deleteKey(alias: string): Promise<void>;
}
/** Assurance is self-reported. Hardware attestation is a future production upgrade, not a trust claim. */
export interface AccountRecord extends FederationPrincipal {
  alias: string;
  deviceId: string;
  publicKey: string;
  assurance: 'hardware' | 'software';
  trust?: DeviceEnrollmentResponse['trust'];
  revocationEpoch?: number;
  orgClaims?: IdentityDeviceStatus['orgClaims'];
}
export function grantOrgClaims(record: AccountRecord, networkId: string): FederationOrgClaims | undefined {
  if (record.orgClaims === undefined) return undefined;
  const current = record.orgClaims.find((row) => row.organizationId === networkId);
  if (!current || !validOrgClaims(current)) return undefined;
  const { orgIncarnation, orgRoleRevision, orgRevocationEpoch } = current;
  return { orgIncarnation, orgRoleRevision, orgRevocationEpoch };
}

export function currentGrantMembership(record: AccountRecord, grant: FederationGrant): boolean {
  const current = grantOrgClaims(record, grant.networkId);
  return (
    (record.orgClaims === undefined || !!current) &&
    grant.orgIncarnation === current?.orgIncarnation &&
    grant.orgRoleRevision === current?.orgRoleRevision &&
    grant.orgRevocationEpoch === current?.orgRevocationEpoch
  );
}
export interface AccountStorage {
  read(issuer: string): Promise<AccountRecord | undefined>;
  write(record: AccountRecord): Promise<void>;
  remove(issuer: string): Promise<void>;
}

export function identityIssuer(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('Use the HTTPS origin of your identity home.');
  return url.origin;
}

export async function issuerNamespace(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identityIssuer(value)));
  return `po.account.${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Account keys never enter SecureStore. Only their public identity and native alias do. */
export function createAccountTrust(keys: AccountKeyPort, storage: AccountStorage, now: () => number = Date.now) {
  let writes: Promise<unknown> = Promise.resolve();
  async function prepareKey(issuer: string) {
    const alias = await issuerNamespace(issuer);
    // An interrupted metadata write can leave a native key. Reuse it, never rotate it.
    const key = await keys.getPublicKey(alias).catch(() => keys.generateKey(alias, { requireBiometrics: true }));
    return { alias, ...key };
  }
  return {
    prepareKey,
    prepare(issuerValue: string, subject: string): Promise<AccountRecord> {
      const operation = writes.then(async () => {
        const issuer = identityIssuer(issuerValue);
        const saved = await storage.read(issuer);
        if (saved) {
          if (saved.subject !== subject) throw new Error('This identity home already has an account on this phone.');
          const key = await keys.getPublicKey(saved.alias);
          if (key.publicKey !== saved.publicKey || key.assurance !== saved.assurance)
            throw new Error('The account key changed. Recover your account.');
          return saved;
        }
        const key = await prepareKey(issuer);
        const record: AccountRecord = { issuer, subject, deviceId: crypto.randomUUID(), ...key };
        await storage.write(record);
        return record;
      });
      writes = operation.catch(() => undefined); // Keep the queue usable; the caller receives the rejection.
      return operation;
    },
    async proof(
      record: AccountRecord,
      action: string,
      options: { org?: string; targetDeviceId?: string; enrollment?: boolean; name?: string; model?: string } = {},
    ): Promise<IdentityProof> {
      const issuedAt = now();
      const proof: IdentityProof = {
        deviceId: record.deviceId,
        org: options.org ?? '',
        issuedAt,
        expiresAt: issuedAt + 60_000,
        nonce: crypto.randomUUID(),
        signature: '',
        ...(options.enrollment ? { publicKey: record.publicKey, assurance: record.assurance } : {}),
        ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
        ...(options.name ? { name: options.name.trim().slice(0, 64) } : {}),
        ...(options.model ? { model: options.model.trim().slice(0, 64) } : {}),
      };
      const fields = identityProofFields(record.issuer, record.subject, action, proof);
      proof.signature = await keys.sign(record.alias, attestationBytes('po/identity-mint/v1', fields));
      return proof;
    },
    async approve(
      record: AccountRecord,
      payload: FederationDeviceApproval,
    ): Promise<FederationEnvelope<'po/device-approval/v1'>> {
      if (
        !record.trust ||
        record.trust === 'org-admin' ||
        payload.issuer !== record.issuer ||
        payload.subject !== record.subject ||
        payload.approverDeviceKeyId !== record.deviceId
      )
        throw new Error('A trusted device for this account must approve.');
      return {
        tag: 'po/device-approval/v1',
        payload,
        signature: await keys.sign(record.alias, attestationBytes('po/device-approval/v1', approvalFields(payload))),
      };
    },
    async request(
      record: AccountRecord,
      token: string,
      fields: Pick<
        FederationRequest,
        'destinationHostId' | 'networkId' | 'workspaceId' | 'method' | 'canonicalTarget'
      > & { body?: string | Uint8Array | ArrayBuffer },
    ): Promise<FederationEnvelope<'po/request/v1'>> {
      if (!record.trust || record.trust === 'org-admin')
        throw new Error('Approve this phone before managing workspace providers.');
      const digest = async (value: string | Uint8Array | ArrayBuffer) => {
        const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
        const input =
          bytes instanceof ArrayBuffer
            ? bytes
            : bytes.buffer instanceof ArrayBuffer
              ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
              : new Uint8Array(bytes);
        const hash = await crypto.subtle.digest('SHA-256', input);
        return btoa(String.fromCharCode(...new Uint8Array(hash)))
          .replace(/\+/gu, '-')
          .replace(/\//gu, '_')
          .replace(/=+$/gu, '');
      };
      const { body = '', ...scope } = fields;
      const issuedAt = now();
      // This only bounds the outgoing envelope. The destination still verifies the JWT signature.
      let tokenExpiresAt: number;
      try {
        const segment = token.split('.')[1];
        const claims: unknown = JSON.parse(atob(segment.replace(/-/gu, '+').replace(/_/gu, '/')));
        if (
          !claims ||
          typeof claims !== 'object' ||
          !('exp' in claims) ||
          typeof claims.exp !== 'number' ||
          !Number.isSafeInteger(claims.exp)
        )
          throw new Error('Invalid expiry');
        tokenExpiresAt = claims.exp * 1000;
      } catch {
        throw new Error('The identity token has no valid expiry. Sign in again.');
      }
      if (issuedAt + FEDERATION_FRESHNESS.clockSkew >= tokenExpiresAt)
        throw new Error('The identity token expired. Sign in again.');
      const payload: FederationRequest = {
        ...scope,
        issuer: record.issuer,
        subject: record.subject,
        deviceKeyId: record.deviceId,
        tokenHash: await digest(token),
        bodyDigest: await digest(body),
        issuedAt,
        expiresAt: Math.min(issuedAt + FEDERATION_FRESHNESS.envelope, tokenExpiresAt),
        nonce: crypto.randomUUID(),
      };
      return {
        tag: 'po/request/v1',
        payload,
        signature: await keys.sign(record.alias, attestationBytes('po/request/v1', federationEnvelopeFields(payload))),
      };
    },
    async grant(record: AccountRecord, payload: FederationGrant): Promise<FederationEnvelope<'po/grant/v1'>> {
      if (
        !record.trust ||
        record.trust === 'org-admin' ||
        payload.issuer !== record.issuer ||
        payload.subject !== record.subject ||
        payload.deviceKeyId !== record.deviceId ||
        record.revocationEpoch === undefined ||
        payload.revocationEpoch !== record.revocationEpoch ||
        !currentGrantMembership(record, payload)
      )
        throw new Error('Refresh this phone’s account trust before sharing work.');
      return {
        tag: 'po/grant/v1',
        payload,
        signature: await keys.sign(record.alias, attestationBytes('po/grant/v1', federationEnvelopeFields(payload))),
      };
    },
    async remember(record: AccountRecord, response: DeviceEnrollmentResponse): Promise<AccountRecord> {
      if (response.deviceId !== record.deviceId) throw new Error('Enrollment returned another device.');
      const saved = { ...record, trust: response.trust };
      await storage.write(saved);
      return saved;
    },
    async hydrate(issuer: string, status: IdentityDeviceStatus): Promise<AccountRecord | undefined> {
      const record = await storage.read(identityIssuer(issuer));
      if (!record) return undefined;
      const device = status.devices.find((device) => device.deviceId === record.deviceId && !device.revoked);
      const saved = {
        ...record,
        trust: device?.trust,
        revocationEpoch: device?.revocationEpoch,
        orgClaims: device ? status.orgClaims : undefined,
      };
      await storage.write(saved);
      return saved;
    },
    async forget(record: AccountRecord): Promise<void> {
      await keys.deleteKey(record.alias);
      await storage.remove(record.issuer);
    },
  };
}

/** C10's payload is flat primitives. Byte-compatible with the shared canonical envelope signer. */
function approvalFields(payload: FederationDeviceApproval): string[] {
  return Object.keys(payload)
    .sort()
    .flatMap((key) => [key, JSON.stringify(Reflect.get(payload, key))]);
}

/** A pinned approver is required. Sign-in or an untrusted advertised key cannot create a chain. */
export async function acceptDeviceApproval(input: {
  record: AccountRecord;
  approval: FederationEnvelope<'po/device-approval/v1'>;
  pinnedApprover: { deviceId: string; publicKey: string; person: FederationPrincipal };
  networkId: string;
  now: number;
}): Promise<boolean> {
  const { record, approval, pinnedApprover, now } = input;
  const payload = approval.payload;
  if (
    approval.tag !== 'po/device-approval/v1' ||
    payload.issuer !== record.issuer ||
    payload.subject !== record.subject ||
    pinnedApprover.person.issuer !== record.issuer ||
    pinnedApprover.person.subject !== record.subject ||
    payload.newDeviceKey !== record.publicKey ||
    payload.newDeviceKeyId !== record.deviceId ||
    payload.approverDeviceKeyId !== pinnedApprover.deviceId ||
    payload.networkId !== input.networkId ||
    !Number.isSafeInteger(payload.issuedAt) ||
    !Number.isSafeInteger(payload.expiresAt) ||
    payload.expiresAt <= payload.issuedAt ||
    payload.issuedAt > now + 30_000 ||
    now > payload.expiresAt - 30_000
  )
    return false;
  return verifyAttestation(pinnedApprover.publicKey, approval.tag, approvalFields(payload), approval.signature);
}

/** Recovery does not silently unlock an existing hub. Its own QR pin is still necessary. */
export function hasOwnerControl(record: AccountRecord, qrPinned: boolean): boolean {
  return !!record.trust && record.trust !== 'org-admin' && (record.trust !== 'recovered' || qrPinned);
}
