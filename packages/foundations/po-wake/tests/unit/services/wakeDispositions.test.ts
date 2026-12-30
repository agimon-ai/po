import { describe, expect, it, vi } from 'vitest';

import { canonicalizeWakeOwnerPrincipal, createWakeDispositionsService } from '../../../src/services/wakeDispositions';
import type {
  VerifiedWakeDispositionCaller,
  WakeDispositionCallerResolver,
} from '../../../src/services/wakeDispositions';
import type {
  DismissOpportunityInput,
  DispositionResult,
  SnoozeOpportunityInput,
  WakeDispositionRecord,
  WakeOpportunityStore,
} from '../../../src/services/wakeOpportunityStore/type';

const OWNER = { workspaceId: 'ws-1', sessionId: 'sess-1' };
const T0 = 1_700_000_000_000;
const VERIFIED_OWNER: VerifiedWakeDispositionCaller = {
  actorKind: 'owner',
  issuer: 'https://issuer.example.com',
  subject: 'user-alice',
  verified: true,
};
const EXPECTED_PRINCIPAL = canonicalizeWakeOwnerPrincipal(VERIFIED_OWNER.issuer, VERIFIED_OWNER.subject);

function createMockStore(overrides?: {
  dismiss?: (input: DismissOpportunityInput) => Promise<DispositionResult>;
  snooze?: (input: SnoozeOpportunityInput) => Promise<DispositionResult>;
}) {
  const defaultDisposition = (
    action: 'dismiss' | 'snooze',
    input: DismissOpportunityInput | SnoozeOpportunityInput,
  ): WakeDispositionRecord => ({
    workspaceId: input.owner.workspaceId,
    sessionId: input.owner.sessionId,
    requestId: input.requestId,
    itemId: input.itemId,
    expectedRevision: input.expectedRevision,
    action,
    ownerPrincipal: input.ownerPrincipal,
    untilAt: 'until' in input ? input.until : null,
    createdAt: input.now,
  });

  const dismiss = vi.fn<WakeOpportunityStore['dismiss']>(
    overrides?.dismiss ?? (async (input) => ({ status: 'applied', disposition: defaultDisposition('dismiss', input) })),
  );
  const snooze = vi.fn<WakeOpportunityStore['snooze']>(
    overrides?.snooze ?? (async (input) => ({ status: 'applied', disposition: defaultDisposition('snooze', input) })),
  );
  return { dismiss, snooze };
}

describe('canonicalizeWakeOwnerPrincipal', () => {
  it('encodes issuer and subject unambiguously without delimiter collisions', () => {
    const a = canonicalizeWakeOwnerPrincipal('https://a:b', 'c');
    const b = canonicalizeWakeOwnerPrincipal('https://a', 'b:c');
    expect(a).not.toBe(b);
    expect(a).toBe('owner:https%3A%2F%2Fa%3Ab:c');
    expect(b).toBe('owner:https%3A%2F%2Fa:b%3Ac');
  });

  it('rejects empty, whitespace-only, or untrimmed issuer/subject', () => {
    expect(() => canonicalizeWakeOwnerPrincipal('', 'sub')).toThrow();
    expect(() => canonicalizeWakeOwnerPrincipal('iss', '')).toThrow();
    expect(() => canonicalizeWakeOwnerPrincipal('   ', 'sub')).toThrow();
    expect(() => canonicalizeWakeOwnerPrincipal(' iss', 'sub')).toThrow();
    expect(() => canonicalizeWakeOwnerPrincipal('iss', 'sub ')).toThrow();
  });
});

describe('createWakeDispositionsService', () => {
  it('forwards verified owner dismiss and snooze using canonical issuer+subject principal', async () => {
    const store = createMockStore();
    const service = createWakeDispositionsService({
      owner: OWNER,
      store,
      resolveCaller: () => VERIFIED_OWNER,
      now: () => T0,
    });

    const dismissed = await service.dismiss({
      itemId: 'opp-1',
      expectedRevision: 'rev-1',
      requestId: 'req-dismiss-1',
    });
    expect(dismissed.status).toBe('applied');
    expect(store.dismiss).toHaveBeenCalledTimes(1);
    expect(store.dismiss).toHaveBeenCalledWith({
      owner: OWNER,
      ownerPrincipal: EXPECTED_PRINCIPAL,
      itemId: 'opp-1',
      expectedRevision: 'rev-1',
      requestId: 'req-dismiss-1',
      now: T0,
    });

    const until = T0 + 15 * 60_000;
    const snoozed = await service.snooze({
      itemId: 'opp-1',
      expectedRevision: 'rev-1',
      until,
      requestId: 'req-snooze-1',
    });
    expect(snoozed.status).toBe('applied');
    expect(store.snooze).toHaveBeenCalledTimes(1);
    expect(store.snooze).toHaveBeenCalledWith({
      owner: OWNER,
      ownerPrincipal: EXPECTED_PRINCIPAL,
      itemId: 'opp-1',
      expectedRevision: 'rev-1',
      until,
      requestId: 'req-snooze-1',
      now: T0,
    });
  });

  it.each([
    'principal',
    'ownerPrincipal',
    'owner_principal',
    'issuer',
    'subject',
    'actor',
    'actorKind',
    'actor_kind',
    'caller',
    'verified',
    'owner',
    'workspaceId',
    'sessionId',
    'userId',
    'user',
    'identity',
  ])('rejects caller-supplied %s field without calling resolver or store', async (forbiddenKey) => {
    const store = createMockStore();
    const resolveCaller = vi.fn<WakeDispositionCallerResolver>(() => VERIFIED_OWNER);
    const service = createWakeDispositionsService({
      owner: OWNER,
      store,
      resolveCaller,
      now: () => T0,
    });

    const dismissPayload = {
      itemId: 'opp-1',
      expectedRevision: 'rev-1',
      requestId: 'req-1',
      [forbiddenKey]: 'spoofed',
    };
    expect(await service.dismiss(dismissPayload)).toEqual({ status: 'caller_principal_rejected' });

    const snoozePayload = {
      itemId: 'opp-1',
      expectedRevision: 'rev-1',
      until: T0 + 60_000,
      requestId: 'req-2',
      [forbiddenKey]: undefined,
    };
    expect(await service.snooze(snoozePayload)).toEqual({ status: 'caller_principal_rejected' });

    expect(resolveCaller).not.toHaveBeenCalled();
    expect(store.dismiss).not.toHaveBeenCalled();
    expect(store.snooze).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'undefined caller', resolve: () => undefined },
    { label: 'unverified flag false', resolve: () => ({ ...VERIFIED_OWNER, verified: false }) },
    {
      label: 'missing verified flag',
      resolve: () =>
        ({ actorKind: 'owner', issuer: 'https://iss', subject: 'sub' }) as unknown as VerifiedWakeDispositionCaller,
    },
    { label: 'empty issuer', resolve: () => ({ ...VERIFIED_OWNER, issuer: '' }) },
    { label: 'whitespace issuer', resolve: () => ({ ...VERIFIED_OWNER, issuer: '   ' }) },
    { label: 'untrimmed issuer', resolve: () => ({ ...VERIFIED_OWNER, issuer: ' https://iss' }) },
    { label: 'empty subject', resolve: () => ({ ...VERIFIED_OWNER, subject: '' }) },
    { label: 'untrimmed subject', resolve: () => ({ ...VERIFIED_OWNER, subject: 'user-alice ' }) },
    {
      label: 'sync throw',
      resolve: () => {
        throw new Error('auth backend down');
      },
    },
    {
      label: 'async reject',
      resolve: async () => {
        throw new Error('token verification failed');
      },
    },
    { label: 'missing resolver', resolve: undefined as unknown as WakeDispositionCallerResolver },
  ])('fails closed with unauthenticated for $label', async ({ resolve }) => {
    const store = createMockStore();
    const service = createWakeDispositionsService({
      owner: OWNER,
      store,
      resolveCaller: resolve,
      now: () => T0,
    });

    expect(await service.dismiss({ itemId: 'opp-1', expectedRevision: 'rev-1', requestId: 'req-1' })).toEqual({
      status: 'unauthenticated',
    });
    expect(
      await service.snooze({ itemId: 'opp-1', expectedRevision: 'rev-1', until: T0 + 60_000, requestId: 'req-2' }),
    ).toEqual({ status: 'unauthenticated' });
    expect(store.dismiss).not.toHaveBeenCalled();
    expect(store.snooze).not.toHaveBeenCalled();
  });

  it.each([
    { actorKind: 'agent' as const, expected: 'forbidden_agent' as const },
    { actorKind: 'assistant' as const, expected: 'forbidden_agent' as const },
    { actorKind: 'service' as const, expected: 'forbidden_owner' as const },
    { actorKind: 'system' as const, expected: 'forbidden_owner' as const },
    { actorKind: 'unknown' as unknown as 'owner', expected: 'forbidden_owner' as const },
  ])('rejects $actorKind caller with $expected', async ({ actorKind, expected }) => {
    const store = createMockStore();
    const service = createWakeDispositionsService({
      owner: OWNER,
      store,
      resolveCaller: () => ({ ...VERIFIED_OWNER, actorKind }),
      now: () => T0,
    });

    expect(await service.dismiss({ itemId: 'opp-1', expectedRevision: 'rev-1', requestId: 'req-1' })).toEqual({
      status: expected,
    });
    expect(
      await service.snooze({ itemId: 'opp-1', expectedRevision: 'rev-1', until: T0 + 60_000, requestId: 'req-2' }),
    ).toEqual({ status: expected });
    expect(store.dismiss).not.toHaveBeenCalled();
    expect(store.snooze).not.toHaveBeenCalled();
  });

  it('validates request shape, snooze window, owner scope, and clock', async () => {
    const store = createMockStore();
    const service = createWakeDispositionsService({
      owner: OWNER,
      store,
      resolveCaller: () => VERIFIED_OWNER,
      now: () => T0,
    });

    expect(await service.dismiss({ itemId: '', expectedRevision: 'rev-1', requestId: 'req-1' })).toEqual({
      status: 'invalid_request',
    });
    expect(await service.dismiss({ itemId: 'opp-1', expectedRevision: ' rev-1', requestId: 'req-1' })).toEqual({
      status: 'invalid_request',
    });
    expect(await service.dismiss({ itemId: 'opp-1', expectedRevision: 'rev-1', requestId: '   ' })).toEqual({
      status: 'invalid_request',
    });
    expect(
      await service.dismiss({
        itemId: 'opp-1',
        expectedRevision: 'rev-1',
        requestId: 'req-1',
        extra: true,
      } as unknown as { itemId: string; expectedRevision: string; requestId: string }),
    ).toEqual({ status: 'invalid_request' });
    expect(
      await service.snooze({ itemId: 'opp-1', expectedRevision: 'rev-1', until: Number.NaN, requestId: 'req-1' }),
    ).toEqual({ status: 'invalid_request' });
    expect(await service.snooze({ itemId: 'opp-1', expectedRevision: 'rev-1', until: T0, requestId: 'req-1' })).toEqual(
      { status: 'invalid_until' },
    );
    expect(
      await service.snooze({ itemId: 'opp-1', expectedRevision: 'rev-1', until: T0 - 1, requestId: 'req-1' }),
    ).toEqual({ status: 'invalid_until' });

    const badClock = createWakeDispositionsService({
      owner: OWNER,
      store,
      resolveCaller: () => VERIFIED_OWNER,
      now: () => Number.POSITIVE_INFINITY,
    });
    expect(await badClock.dismiss({ itemId: 'opp-1', expectedRevision: 'rev-1', requestId: 'req-1' })).toEqual({
      status: 'invalid_request',
    });

    const badOwner = createWakeDispositionsService({
      owner: { workspaceId: '', sessionId: 'sess-1' },
      store,
      resolveCaller: () => VERIFIED_OWNER,
      now: () => T0,
    });
    expect(await badOwner.dismiss({ itemId: 'opp-1', expectedRevision: 'rev-1', requestId: 'req-1' })).toEqual({
      status: 'invalid_request',
    });

    expect(store.dismiss).not.toHaveBeenCalled();
    expect(store.snooze).not.toHaveBeenCalled();
  });

  it('propagates store outcomes unchanged (cross-owner, stale revision, idempotency conflict, replay, not found)', async () => {
    for (const outcome of [
      { status: 'forbidden_owner' as const },
      { status: 'stale_revision' as const },
      { status: 'idempotency_conflict' as const },
      { status: 'not_found' as const },
      { status: 'invalid_until' as const },
    ]) {
      const store = createMockStore({
        dismiss: async () => outcome,
        snooze: async () => outcome,
      });
      const service = createWakeDispositionsService({
        owner: OWNER,
        store,
        resolveCaller: () => VERIFIED_OWNER,
        now: () => T0,
      });

      expect(await service.dismiss({ itemId: 'opp-1', expectedRevision: 'rev-1', requestId: 'req-1' })).toEqual(
        outcome,
      );
      expect(
        await service.snooze({ itemId: 'opp-1', expectedRevision: 'rev-1', until: T0 + 60_000, requestId: 'req-2' }),
      ).toEqual(outcome);
    }
  });
});
