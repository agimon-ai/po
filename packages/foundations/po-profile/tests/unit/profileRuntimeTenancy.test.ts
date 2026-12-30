import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import { createProfileSessionTenancyVerifier } from '../../src/services/intelligenceContribution';
import { createProfileRuntime } from '../../src/services/profileRuntime';
import type { VerifiedAppliedProfileTenancy } from '../../src/services/profileRuntime/type';
import type { MemberProfilePersona, OrgProfilePin, TenantProfiles } from '../../src/services/profileTenancy/type';

function makeLocalAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'local',
    principalSubject: 'owner',
    identityKind: 'local-owner',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'pk:personal:owner',
    sessionId: 'sess-1',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session:sess-1'],
    authorityFingerprint: 'fp-local-1',
    ...overrides,
  };
}

function makeHostedOrgAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://auth.example',
    principalSubject: 'user-1',
    identityKind: 'hosted',
    constituency: 'org-seat',
    lane: 'organizational',
    partitionKey: 'pk:org:acme',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    sessionGeneration: 'gen-1',
    seatId: 'seat-exec',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session:sess-1'],
    authorityFingerprint: 'fp-org-1',
    ...overrides,
  };
}

function makeOrgPin(overrides: Partial<OrgProfilePin> = {}): OrgProfilePin {
  return {
    ref: { scope: 'org', id: 'exec' },
    version: 3,
    personaPrompt: 'PRIVATE_CANARY_PERSONA',
    routines: [
      {
        id: 'daily-brief',
        objective: 'PRIVATE_CANARY_ROUTINE',
        checks: ['Check P1 queue'],
      },
    ],
    objectives: [
      {
        id: 'obj-1',
        measure: 'PRIVATE_CANARY_OBJECTIVE',
        unit: 'brief',
        target: 1,
        doneCondition: '1 brief delivered',
        requiredEvidence: 'receipt',
        window: { period: 'daily', timeZone: 'UTC' },
      },
    ],
    ...overrides,
  };
}

function makeMemberPersona(overrides: Partial<MemberProfilePersona> = {}): MemberProfilePersona {
  return {
    ref: { scope: 'member', id: 'alice' },
    personaPrompt: 'PRIVATE_CANARY_MEMBER',
    ...overrides,
  };
}

function makeTenancyStub(
  overrides: Partial<Pick<TenantProfiles, 'pinOrg' | 'readMember'>> = {},
): Pick<TenantProfiles, 'pinOrg' | 'readMember'> {
  return {
    pinOrg: vi.fn(async () => makeOrgPin()),
    readMember: vi.fn(async () => makeMemberPersona()),
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ProfileRuntime.verifyAppliedTenancy', () => {
  it('fails closed when no verifier or tenancy foundation is wired', async () => {
    const runtime = createProfileRuntime({
      profileName: 'org:exec',
      readBinding: () => undefined,
    });
    const controller = new AbortController();

    expect(await runtime.verifyAppliedTenancy?.(makeHostedOrgAuthority(), controller.signal)).toBeUndefined();
    expect(await runtime.verifyAppliedTenancy?.(makeLocalAuthority(), controller.signal)).toBeUndefined();
    await runtime.dispose();
  });

  it('exposes minimal frozen org-seat facts from createProfileSessionTenancyVerifier and strips routines/objectives canaries', async () => {
    const pinOrg = vi.fn(async () => makeOrgPin());
    const readMember = vi.fn(async () => makeMemberPersona());
    const sessionController = new AbortController();
    const verifier = createProfileSessionTenancyVerifier({
      readTenancy: () => makeTenancyStub({ pinOrg, readMember }),
      readStarter: () => ({ issuer: 'https://auth.example', subject: 'user-1', org: 'acme' }),
      readAppliedOwner: () => undefined,
      readWorkspaceId: () => 'ws-1',
      readSessionId: () => 'sess-1',
      signal: sessionController.signal,
    });

    const runtime = createProfileRuntime({
      profileName: 'exec',
      readBinding: () => undefined,
      verifyAppliedTenancy: (snapshot, authority, signal) =>
        verifier(snapshot, { authority, now: '2026-12-21T00:00:00.000Z', signal }),
    });

    const result = await runtime.verifyAppliedTenancy?.(makeHostedOrgAuthority(), new AbortController().signal);

    expect(pinOrg).toHaveBeenCalledWith(
      { issuer: 'https://auth.example', subject: 'user-1', org: 'acme' },
      'ws-1',
      'sess-1',
      'exec',
      'read',
    );
    expect(readMember).not.toHaveBeenCalled();
    expect(result).toEqual({
      scope: 'org-seat',
      profileName: 'exec',
      orgProfileId: 'exec',
      org: 'acme',
      version: 3,
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      seatId: 'seat-exec',
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY_ROUTINE');
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY_OBJECTIVE');
    expect('routines' in (result as Record<string, unknown>)).toBe(false);
    expect('objectives' in (result as Record<string, unknown>)).toBe(false);
    await runtime.dispose();
  });

  it('rejects spoofed org: prefix in local host and never falls back to readMember when hosted pinOrg fails', async () => {
    // 1. Local host with spoofed org: prefix
    const localController = new AbortController();
    const localVerifier = createProfileSessionTenancyVerifier({
      readTenancy: () => undefined,
      readStarter: () => undefined,
      readAppliedOwner: () => ({ name: 'org:exec', origin: 'personal' }),
      readWorkspaceId: () => undefined,
      readSessionId: () => 'sess-1',
      signal: localController.signal,
    });
    const localRuntime = createProfileRuntime({
      profileName: 'org:exec',
      readBinding: () => undefined,
      verifyAppliedTenancy: (snapshot, authority, signal) =>
        localVerifier(snapshot, { authority, now: '2026-12-21T00:00:00.000Z', signal }),
    });
    expect(
      await localRuntime.verifyAppliedTenancy?.(makeLocalAuthority(), new AbortController().signal),
    ).toBeUndefined();
    expect(
      await localRuntime.verifyAppliedTenancy?.(makeHostedOrgAuthority(), new AbortController().signal),
    ).toBeUndefined();
    await localRuntime.dispose();

    // 2. Hosted session where pinOrg rejects on spoofed org: prefix
    const rejectingPinOrg = vi.fn(async () => {
      throw new Error('forbidden');
    });
    const readMember = vi.fn(async () => makeMemberPersona({ ref: { scope: 'member', id: 'org:exec' } }));
    const hostedController = new AbortController();
    const hostedVerifier = createProfileSessionTenancyVerifier({
      readTenancy: () => makeTenancyStub({ pinOrg: rejectingPinOrg, readMember }),
      readStarter: () => ({ issuer: 'https://auth.example', subject: 'user-1', org: 'acme' }),
      readAppliedOwner: () => undefined,
      readWorkspaceId: () => 'ws-1',
      readSessionId: () => 'sess-1',
      signal: hostedController.signal,
    });
    const hostedRuntime = createProfileRuntime({
      profileName: 'org:exec',
      readBinding: () => undefined,
      verifyAppliedTenancy: (snapshot, authority, signal) =>
        hostedVerifier(snapshot, { authority, now: '2026-12-21T00:00:00.000Z', signal }),
    });
    const privateAuthority = makeHostedOrgAuthority({
      constituency: 'personal',
      lane: 'private',
      seatId: undefined,
    });
    expect(await hostedRuntime.verifyAppliedTenancy?.(privateAuthority, new AbortController().signal)).toBeUndefined();
    expect(rejectingPinOrg).toHaveBeenCalledTimes(1);
    expect(readMember).not.toHaveBeenCalled();
    await hostedRuntime.dispose();
  });

  it('verifies hosted personal via readMember and local-owner via proven appliedOwner', async () => {
    const readMember = vi.fn(async () => makeMemberPersona({ ref: { scope: 'member', id: 'alice' } }));
    const pinOrg = vi.fn(async () => makeOrgPin());
    const hostedVerifier = createProfileSessionTenancyVerifier({
      readTenancy: () => makeTenancyStub({ pinOrg, readMember }),
      readStarter: () => ({ issuer: 'https://auth.example', subject: 'user-1', org: 'acme' }),
      readAppliedOwner: () => undefined,
      readWorkspaceId: () => 'ws-1',
      readSessionId: () => 'sess-1',
      signal: new AbortController().signal,
    });
    const hostedRuntime = createProfileRuntime({
      profileName: 'alice',
      readBinding: () => undefined,
      verifyAppliedTenancy: (snapshot, authority, signal) =>
        hostedVerifier(snapshot, { authority, now: '2026-12-21T00:00:00.000Z', signal }),
    });
    const hostedPersonal = makeHostedOrgAuthority({
      constituency: 'personal',
      lane: 'private',
      seatId: undefined,
    });
    const hostedResult = await hostedRuntime.verifyAppliedTenancy?.(hostedPersonal, new AbortController().signal);
    expect(hostedResult).toEqual({
      scope: 'personal',
      profileName: 'alice',
      principalIssuer: 'https://auth.example',
      principalSubject: 'user-1',
    });
    expect(pinOrg).not.toHaveBeenCalled();
    await hostedRuntime.dispose();

    const localVerifier = createProfileSessionTenancyVerifier({
      readTenancy: () => undefined,
      readStarter: () => undefined,
      readAppliedOwner: () => ({ name: 'personal-1', origin: 'personal' }),
      readWorkspaceId: () => undefined,
      readSessionId: () => 'sess-1',
      signal: new AbortController().signal,
    });
    const localRuntime = createProfileRuntime({
      profileName: 'personal-1',
      readBinding: () => undefined,
      verifyAppliedTenancy: (snapshot, authority, signal) =>
        localVerifier(snapshot, { authority, now: '2026-12-21T00:00:00.000Z', signal }),
    });
    expect(await localRuntime.verifyAppliedTenancy?.(makeLocalAuthority(), new AbortController().signal)).toEqual({
      scope: 'personal',
      profileName: 'personal-1',
      principalIssuer: 'local',
      principalSubject: 'owner',
    });
    await localRuntime.dispose();
  });

  it('rejects mismatched verifier results and invalid org-seat facts', async () => {
    const cases: Array<VerifiedAppliedProfileTenancy | undefined> = [
      undefined,
      {
        scope: 'personal',
        profileName: 'wrong-profile',
        principalIssuer: 'local',
        principalSubject: 'owner',
      },
      {
        scope: 'personal',
        profileName: 'exec',
        principalIssuer: 'https://other.example',
        principalSubject: 'user-1',
      },
      {
        scope: 'org-seat',
        profileName: 'exec',
        orgProfileId: '',
        version: 1,
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      },
      {
        scope: 'org-seat',
        profileName: 'exec',
        orgProfileId: 'exec',
        version: -1,
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      },
      {
        scope: 'org-seat',
        profileName: 'exec',
        orgProfileId: 'exec',
        version: 1,
        workspaceId: 'ws-other',
        sessionId: 'sess-1',
      },
      {
        scope: 'org-seat',
        profileName: 'exec',
        orgProfileId: 'exec',
        version: 1,
        workspaceId: 'ws-1',
        sessionId: 'sess-other',
      },
    ];

    for (const candidate of cases) {
      const runtime = createProfileRuntime({
        profileName: 'exec',
        readBinding: () => undefined,
        verifyAppliedTenancy: async () => candidate,
      });
      const authority = candidate?.scope === 'personal' ? makeLocalAuthority() : makeHostedOrgAuthority();
      expect(await runtime.verifyAppliedTenancy?.(authority, new AbortController().signal)).toBeUndefined();
      await runtime.dispose();
    }

    // Missing authority.workspaceId must fail closed for org-seat
    const runtime = createProfileRuntime({
      profileName: 'exec',
      readBinding: () => undefined,
      verifyAppliedTenancy: async () => ({
        scope: 'org-seat',
        profileName: 'exec',
        orgProfileId: 'exec',
        version: 1,
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      }),
    });
    expect(
      await runtime.verifyAppliedTenancy?.(
        makeHostedOrgAuthority({ workspaceId: undefined }),
        new AbortController().signal,
      ),
    ).toBeUndefined();
    await runtime.dispose();
  });

  it('re-validates snapshot after awaiting and fails closed on select swap, invalidate, dispose, and abort', async () => {
    const validOrg: VerifiedAppliedProfileTenancy = {
      scope: 'org-seat',
      profileName: 'exec',
      orgProfileId: 'exec',
      org: 'acme',
      version: 1,
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
    };

    // 1. select() swaps snapshot while verifier is pending
    {
      const gate = deferred<VerifiedAppliedProfileTenancy>();
      const runtime = createProfileRuntime({
        profileName: 'exec',
        readBinding: () => undefined,
        verifyAppliedTenancy: () => gate.promise,
      });
      const pending = runtime.verifyAppliedTenancy!(makeHostedOrgAuthority(), new AbortController().signal);
      await runtime.select('other');
      gate.resolve(validOrg);
      expect(await pending).toBeUndefined();
      await runtime.dispose();
    }

    // 2. invalidate() while verifier is pending
    {
      const gate = deferred<VerifiedAppliedProfileTenancy>();
      const runtime = createProfileRuntime({
        profileName: 'exec',
        readBinding: () => undefined,
        verifyAppliedTenancy: () => gate.promise,
      });
      const pending = runtime.verifyAppliedTenancy!(makeHostedOrgAuthority(), new AbortController().signal);
      runtime.invalidate();
      gate.resolve(validOrg);
      expect(await pending).toBeUndefined();
      await runtime.dispose();
    }

    // 3. dispose() while verifier is pending and subsequent calls fail closed
    {
      const gate = deferred<VerifiedAppliedProfileTenancy>();
      const runtime = createProfileRuntime({
        profileName: 'exec',
        readBinding: () => undefined,
        verifyAppliedTenancy: () => gate.promise,
      });
      const pending = runtime.verifyAppliedTenancy!(makeHostedOrgAuthority(), new AbortController().signal);
      await runtime.dispose();
      gate.resolve(validOrg);
      expect(await pending).toBeUndefined();
      expect(
        await runtime.verifyAppliedTenancy!(makeHostedOrgAuthority(), new AbortController().signal),
      ).toBeUndefined();
    }

    // 4. Request AbortSignal aborted while verifier is pending
    {
      const gate = deferred<VerifiedAppliedProfileTenancy>();
      const controller = new AbortController();
      const runtime = createProfileRuntime({
        profileName: 'exec',
        readBinding: () => undefined,
        verifyAppliedTenancy: () => gate.promise,
      });
      const pending = runtime.verifyAppliedTenancy!(makeHostedOrgAuthority(), controller.signal);
      controller.abort();
      gate.resolve(validOrg);
      expect(await pending).toBeUndefined();
      await runtime.dispose();
    }
  });
});
