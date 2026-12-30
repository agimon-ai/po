import { splitConsentOperations, type FederationEnvelope, type FederationGrant } from '@agimon-ai/po-core/native';
import type { FederationWorkPaused } from '@agimon-ai/po-core/packageApi';
import { FEDERATION_FRESHNESS } from '@agimon-ai/po-web-security/browser';

import { currentGrantMembership, grantOrgClaims, type AccountRecord } from '../accountTrust';

export type SignedGrant = FederationEnvelope<'po/grant/v1'>;
const VAULT_MEMBER_OPERATIONS = [
  'vault.member.list',
  'vault.member.get',
  'vault.member.put',
  'vault.member.delete',
  'vault.member.lease',
] as const;
export type GrantScope = Pick<
  FederationGrant,
  | 'networkId'
  | 'workspaceId'
  | 'callingHostId'
  | 'targetHostId'
  | 'callingEnrollmentGeneration'
  | 'targetEnrollmentGeneration'
  | 'operations'
  | 'constraints'
>;
export interface SavedGrant {
  workId: string;
  envelope: SignedGrant;
}
export interface GrantStorage {
  read(issuer: string): Promise<SavedGrant[]>;
  write(issuer: string, grants: SavedGrant[]): Promise<void>;
}
export interface GrantPorts {
  storage: GrantStorage;
  /** Must fetch the issuer's current device status, not cached enrollment metadata. */
  account(issuer: string): Promise<AccountRecord>;
  sign(record: AccountRecord, payload: FederationGrant): Promise<SignedGrant>;
  now(): number;
  deliver?(workId: string, envelope: SignedGrant): Promise<void>;
}

/** Native consent lifecycle. Session and calendar callers receive the envelope to hand to their host. */
export function createAccountGrants(ports: GrantPorts) {
  let writes: Promise<unknown> = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = writes.then(action);
    writes = result.catch(() => undefined); // Caller receives the failure; later operations may retry.
    return result;
  }
  async function sign(
    record: AccountRecord,
    scope: GrantScope,
    grantId: string = crypto.randomUUID(),
  ): Promise<SignedGrant> {
    if (!Number.isSafeInteger(record.revocationEpoch) || record.revocationEpoch! < 0)
      throw new Error('Refresh your account before sharing work.');
    if (!scope.operations.length || scope.operations.some((operation) => !operation))
      throw new Error('Choose the work this host may do.');
    const now = ports.now();
    const claims = grantOrgClaims(record, scope.networkId);
    if (record.orgClaims !== undefined && !claims)
      throw new Error('Refresh your organization membership before sharing work.');
    return ports.sign(record, {
      ...scope,
      ...claims,
      issuer: record.issuer,
      subject: record.subject,
      deviceKeyId: record.deviceId,
      revocationEpoch: record.revocationEpoch,
      grantId,
      notBefore: now,
      issuedAt: now,
      expiresAt: now + FEDERATION_FRESHNESS.grant,
      redelegable: false,
    });
  }
  const start = (issuer: string, workId: string, scope: GrantScope) =>
    serial(async () => {
      // A host needs no grant to reach itself, except to read the settings kept by the sign-in server it runs.
      if (scope.callingHostId === scope.targetHostId && !scope.operations.includes('settings.global.read'))
        return undefined;
      const record = await ports.account(issuer);
      if (record.issuer !== issuer) throw new Error('The account belongs to another identity home.');
      const envelope = await sign(record, scope);
      const saved = await ports.storage.read(issuer);
      await ports.storage.write(issuer, [
        // One grant per piece of work, host and organization: a person's team settings sit beside their own.
        ...saved.filter(
          (item) =>
            item.workId !== workId ||
            item.envelope.payload.callingHostId !== scope.callingHostId ||
            item.envelope.payload.networkId !== scope.networkId,
        ),
        { workId, envelope },
      ]);
      await ports.deliver?.(workId, envelope);
      return envelope;
    });
  return {
    clear: (issuer: string) => serial(() => ports.storage.write(issuer, [])),
    /** Provider permissions are renewed explicitly and posted together, never renewed only on this phone. */
    providerConsent(
      issuer: string,
      scope: Omit<GrantScope, 'constraints'>,
      packageName: string,
    ): Promise<SignedGrant[]> {
      return serial(async () => {
        const record = await ports.account(issuer);
        if (record.issuer !== issuer) throw new Error('The account belongs to another identity home.');
        const { read, write } = splitConsentOperations(scope.operations);
        if (!read.length || !write.length) throw new Error('This provider needs both read and write operations.');
        const grants: SignedGrant[] = [];
        for (const operations of [read, write]) {
          grants.push(await sign(record, { ...scope, operations, constraints: { package: packageName } }));
        }
        return grants;
      });
    },
    start,
    onSessionStart: (issuer: string, workId: string, scope: GrantScope) =>
      start(issuer, workId, {
        ...scope,
        operations: [...new Set([...scope.operations, ...VAULT_MEMBER_OPERATIONS])],
      }),
    onJobCreated: start,
    /** Expired grants need an explicit renew action, never silent consent on open. */
    onAppOpen(issuer: string): Promise<SignedGrant[]> {
      return serial(async () => {
        const saved = await ports.storage.read(issuer);
        const now = ports.now();
        const due = saved.filter(
          ({ envelope: { payload } }) =>
            payload.issuer === issuer &&
            payload.expiresAt > now &&
            payload.expiresAt - now <= FEDERATION_FRESHNESS.grantRenewalWindow,
        );
        if (!due.length) return [];
        const record = await ports.account(issuer);
        const renewed: SignedGrant[] = [];
        for (const item of due) {
          // Recovery or another account cannot silently re-authorize old consent.
          if (
            record.issuer !== issuer ||
            item.envelope.payload.subject !== record.subject ||
            item.envelope.payload.revocationEpoch !== record.revocationEpoch ||
            !currentGrantMembership(record, item.envelope.payload)
          )
            continue;
          const envelope = await sign(record, item.envelope.payload, item.envelope.payload.grantId);
          item.envelope = envelope;
          await ports.deliver?.(item.workId, envelope);
          renewed.push(envelope);
        }
        await ports.storage.write(issuer, saved);
        return renewed;
      });
    },
    renew(issuer: string, grantId: string): Promise<SignedGrant> {
      return serial(async () => {
        const saved = await ports.storage.read(issuer);
        const item = saved.find(
          ({ envelope }) => envelope.payload.grantId === grantId && envelope.payload.issuer === issuer,
        );
        if (!item) throw new Error('This shared work is no longer saved on this phone.');
        const record = await ports.account(issuer);
        if (record.issuer !== issuer || record.subject !== item.envelope.payload.subject)
          throw new Error('Sign in to the account that shared this work.');
        item.envelope = await sign(record, item.envelope.payload, grantId);
        await ports.deliver?.(item.workId, item.envelope);
        await ports.storage.write(issuer, saved);
        return item.envelope;
      });
    },
    async notice(issuer: string, event: FederationWorkPaused, callingHostId: string): Promise<SavedGrant | undefined> {
      const saved = await ports.storage.read(issuer);
      return saved.find(
        ({ workId, envelope }) =>
          workId === event.workId &&
          envelope.payload.grantId === event.grantId &&
          envelope.payload.issuer === issuer &&
          envelope.payload.callingHostId === callingHostId,
      );
    },
  };
}
