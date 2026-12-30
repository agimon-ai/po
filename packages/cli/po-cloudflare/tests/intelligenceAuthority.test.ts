import { describe, expect, it } from 'vitest';

import {
  createCloudIntelligenceAuthorityService,
  deriveCloudSelfOnlyDestinations,
  isSharedSessionShare,
  isSharedSessionSharing,
} from '../src/composition/intelligenceAuthority';
import { CLOUD_PARITY_LEDGER } from '../src/composition/parityPolicy';
import type { SessionSharing } from '../src/composition/sessionSharing';

describe('Cloud intelligence parity ledger', () => {
  it('mounts @agimon-ai/po-intelligence on both host and session scopes', () => {
    const entry = CLOUD_PARITY_LEDGER.find((row) => row.packageName === '@agimon-ai/po-intelligence');
    expect(entry).toMatchObject({
      packageName: '@agimon-ai/po-intelligence',
      target: 'server',
      profile: 'cloud',
      scopes: ['host', 'session'],
      rollout: 'always',
    });
  });
});

describe('createCloudIntelligenceAuthorityService', () => {
  const hostedPrincipal = {
    issuer: 'https://issuer.example',
    subject: 'user-1',
    identityKind: 'hosted' as const,
    org: 'org-1',
  };

  it('fails closed in hosted mode when verified principal is missing', () => {
    const service = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      principal: () => undefined,
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      trustedAssistant: () => true,
    });

    expect(() => service.resolve()).toThrowError(/local-owner fallback is forbidden/);
  });

  it('fails closed in hosted mode when principal is local-owner', () => {
    const service = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      principal: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      trustedAssistant: () => true,
    });

    expect(() => service.resolve()).toThrowError(/local-owner fallback is forbidden/);
  });

  it('fails closed when authority is no longer current', () => {
    let current = true;
    const service = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      isCurrent: () => current,
      environmentKind: () => 'hosted',
      principal: () => hostedPrincipal,
      trustedAssistant: () => true,
    });

    expect(service.resolve().principalSubject).toBe('user-1');
    current = false;
    expect(() => service.resolve()).toThrowError(/no longer current/);
  });

  it('fails closed when workspace admission is denied', () => {
    const service = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      principal: () => hostedPrincipal,
      workspaceId: () => 'ws-denied',
      allowsWorkspace: () => false,
      trustedAssistant: () => true,
    });

    expect(() => service.resolve()).toThrowError(/not admitted/);
  });

  it('uses explicit localOwner only in local mode and emits narrow self-only destination', () => {
    const service = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-local',
      sessionGeneration: 'gen-local',
      isCurrent: () => true,
      environmentKind: () => 'local',
      principal: () => undefined,
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      trustedAssistant: () => true,
      selfWakeAuthorized: () => true,
      sessionAudience: () => 'private',
    });

    const context = service.resolve();
    expect(context.identityKind).toBe('local-owner');
    expect(context.permittedDestinations).toEqual([`private:${context.partitionKey}`]);
  });

  it('withholds destinations when session audience is shared or wake is unauthorized', () => {
    const sharedService = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-shared',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      principal: () => hostedPrincipal,
      trustedAssistant: () => true,
      selfWakeAuthorized: () => true,
      sessionAudience: () => 'shared',
    });
    expect(sharedService.resolve().permittedDestinations).toEqual([]);

    const noWakeService = createCloudIntelligenceAuthorityService({
      sessionId: 'sess-nowake',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      principal: () => hostedPrincipal,
      trustedAssistant: () => true,
      selfWakeAuthorized: () => false,
      sessionAudience: () => 'private',
    });
    expect(noWakeService.resolve().permittedDestinations).toEqual([]);
  });
});

describe('deriveCloudSelfOnlyDestinations', () => {
  it('allows seat destination only for verified org-seat with authorized self-wake', () => {
    expect(
      deriveCloudSelfOnlyDestinations({
        sessionId: 'sess-org',
        lane: 'organizational',
        constituency: 'org-seat',
        partitionKey: 'org-seat:seat-1',
        trustedAssistant: true,
        sessionAudience: 'shared',
        seatBinding: { seatId: 'seat-1', verified: true },
        selfWakeAuthorized: true,
      }),
    ).toEqual(['seat:seat-1']);

    expect(
      deriveCloudSelfOnlyDestinations({
        sessionId: 'sess-org',
        lane: 'organizational',
        constituency: 'org-seat',
        partitionKey: 'org-seat:seat-1',
        trustedAssistant: true,
        sessionAudience: 'shared',
        seatBinding: { seatId: 'seat-1', verified: false },
        selfWakeAuthorized: true,
      }),
    ).toEqual([]);
  });
});

describe('session sharing audience checks', () => {
  const starter = { issuer: 'https://issuer.example', subject: 'owner', org: 'org-1', incarnation: 1 };

  it('fails closed on non-private or malformed SessionShare', () => {
    expect(isSharedSessionShare(undefined)).toBe(false);
    expect(isSharedSessionShare({ visibility: 'private', view: [], interact: [] })).toBe(false);
    expect(isSharedSessionShare({ visibility: 'private', view: ['peer'], interact: [] })).toBe(true);
    expect(isSharedSessionShare({ visibility: 'private', view: [], interact: ['peer'] })).toBe(true);
    expect(isSharedSessionShare({ visibility: 'team', view: [], interact: [] })).toBe(true);
  });

  it('fails closed on malformed or granted DO SESSION_SHARING records', () => {
    expect(isSharedSessionSharing(starter, undefined)).toBe(false);
    expect(isSharedSessionSharing(starter, { owner: starter, grants: [] })).toBe(false);
    expect(
      isSharedSessionSharing(starter, {
        owner: starter,
        grants: [{ issuer: starter.issuer, subject: 'peer', org: 'org-1', incarnation: 2, level: 'view' }],
      }),
    ).toBe(true);
    const malformed = { owner: { issuer: 'wrong' }, grants: [] } as unknown as SessionSharing;
    expect(isSharedSessionSharing(starter, malformed)).toBe(true);
  });
});
