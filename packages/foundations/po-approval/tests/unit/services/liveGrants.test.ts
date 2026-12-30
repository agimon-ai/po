import { observeApprovalSettlement } from '@agimon-ai/po-core/approval';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it, onTestFinished, vi } from 'vitest';

import { createApprovalGlobalDecideMethod } from '../../../src/extensions/(backend)/_lib/approval-methods.server';
import { createApprovalSession } from '../../../src/services/approvalSession';
import { createApprovalStore } from '../../../src/services/approvalStore';
import { createApprovalRoot } from '../../support/approvalRoot';
import { approvalNamespace, database, migrateApproval } from '../../support/database';

const interactive = { requireInteractiveOwner: true } as const;
const sessionId = 's1';
const key = {
  sessionId,
  owner: 'desktop',
  operationName: 'live_desktop.high_impact_act',
  pin: 'po-live-pin-v1:' + 'f'.repeat(64),
};
async function setup(postgres = false) {
  const pg = postgres ? await createTestPoDb(await openPgliteConnection()) : undefined;
  if (pg) {
    onTestFinished(() => pg.close());
    await migrateApproval(pg);
  }
  const db = pg ? approvalNamespace(pg) : await database();
  const store = await createApprovalStore({ database: db });
  const root = createApprovalRoot({ store, onError: vi.fn() });
  const session = createApprovalSession({ sessionId, root, onError: vi.fn() });
  const foreign = createApprovalSession({ sessionId: 'other', root, onError: vi.fn() });
  onTestFinished(async () => {
    foreign.dispose();
    session.dispose();
    root.dispose();
    await store.close();
  });
  const request = {
    sessionId,
    toolCallId: 'call',
    requirement: 'human' as const,
    operation: { kind: 'grant' as const, name: key.operationName },
    description: { title: 'Send', summary: 'Send message', ownerOnly: true as const },
    input: {
      formatVersion: 2,
      grant: key,
      settlementOwner: 'live-router',
      liveFenceId: 'fence',
      liveExpiresAt: Date.now() + 55_000,
    },
  };
  return { db, root, store, session, service: session.service, foreign: foreign.service, request };
}

async function reviewed(
  service: Awaited<ReturnType<typeof setup>>['service'],
  approvalId: string,
  channel: 'phone' | 'web' = 'phone',
) {
  const viewer = { connectionId: 'verified', channel };
  const reply = await service.reviewLive!({ ...viewer, approvalId, read: () => ({ label: 'Review' }) });
  return { ...viewer, hostOwner: true, liveReviewId: reply?.liveReviewId as string | undefined };
}

it.each(['web', 'phone'] as const)(
  'persists only admitted channel %s and guards both lookup and spend',
  async (channel) => {
    const { db, root, store, service, foreign, request } = await setup();
    const listener = vi.fn();
    const unsubscribe = service.onChanged!(listener);
    const { id } = await service.submit(request);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    listener.mockClear();
    expect(await foreign.withdraw!(id)).toBe(false);
    const { liveReviewId, connectionId } = await reviewed(service, id, channel);
    const registerMethod = vi.fn();
    createApprovalGlobalDecideMethod(root).register({ registerMethod } as never);
    const decide = registerMethod.mock.calls[0]![1];
    expect(
      await decide(
        { sessionId, id, revision: 1, decision: 'approve', liveReviewId },
        {
          hostOwner: true,
          interactiveChannel: channel,
          connectionId,
          client: { version: 1, deviceId: '123', clientKind: 'web', deviceName: 'Web', nameUpdatedAt: 1 },
        },
      ),
    ).toEqual({ ok: true });
    expect(listener).not.toHaveBeenCalled();
    expect(
      await db.connection.get('SELECT decided_channel FROM agimon_ai_po_approva_e6c1ec47_requests WHERE id = ?', id),
    ).toEqual({
      decided_channel: channel ?? null,
    });
    expect(await service.decisionStatus!(id)).toMatchObject({
      requirement: 'human',
      decidedBy: 'host:owner',
      decidedChannel: channel,
    });
    expect(await foreign.decisionStatus!(id)).toBeUndefined();
    const lookup = { ...key, approvalId: id };
    await store.update(id, ['approved'], { state: 'succeeded' });
    await service.mintHookGrant!({ ...lookup, operationKind: 'grant', expiresAt: request.input.liveExpiresAt });
    await foreign.expireHookGrantsByApprovalIds!([id]);
    expect(await service.grantDecisionStatus!(id)).toBe('minted');
    expect(await service.checkHookGrants!([lookup])).toEqual([false]);
    expect(await service.commitHookGrants!([lookup])).toBe(false);
    expect(await service.checkHookGrants!([lookup], interactive)).toEqual([!!channel]);
    expect(await service.commitHookGrants!([lookup], interactive)).toBe(!!channel);
    expect(await service.commitHookGrants!([lookup], interactive)).toBe(false);
    await service.expireHookGrantsByApprovalIds!([id]);
    expect(await service.grantDecisionStatus!(id)).toBe(channel ? 'spent' : 'expired');
    expect(await foreign.markLiveSettlementDelivered!(id)).toBe(false);
    expect(await service.markLiveSettlementDelivered!(id)).toBe(true);
    expect((await service.decisionStatus!(id))?.deliveredAt).toBeTypeOf('number');
  },
);

it('keeps noninteractive or non-owner grants compatible only with ordinary calls', async () => {
  const { store, service, request } = await setup();
  for (const [requirement, decidedChannel, decidedBy] of [
    ['ask', 'phone', 'host:owner'],
    ['human', 'web', 'member'],
    ['human', 'voice', 'host:owner'],
  ] as const) {
    const ordinary = { ...key, operationName: 'send', pin: 'standard' };
    const { id } = await store.insert(
      { ...request, requirement, operation: { kind: 'grant', name: 'send' }, input: ordinary },
      { state: 'succeeded', decidedBy, decidedChannel },
    );
    const lookup = { ...ordinary, approvalId: id };
    await service.mintHookGrant!({ ...lookup, operationKind: 'grant', expiresAt: request.input.liveExpiresAt });
    expect(await service.checkHookGrants!([lookup], interactive)).toEqual([false]);
    expect(await service.commitHookGrants!([lookup], interactive)).toBe(false);
    expect(await service.commitHookGrants!([lookup])).toBe(true);
  }
});

it.each(['live_desktop.high_impact_act', 'browse.click', 'live_desktop.high_impact_browse_act'])(
  'binds %s settlement and deadline to the digest and suppresses normal retry delivery',
  async (name) => {
    const { store, service, request, root } = await setup();
    const input = { ...request.input, grant: { ...key, operationName: name } };
    const submit = (fields: Partial<typeof input>) =>
      service.submit({ ...request, operation: { kind: 'grant', name }, input: { ...input, ...fields } });
    await expect(submit({ liveExpiresAt: Date.now() })).rejects.toThrow('expired');
    const { id } = await submit({});
    const current = await store.get(id);
    expect(current?.input).toEqual(input);
    for (const change of [{ liveFenceId: 'next' }, { liveExpiresAt: input.liveExpiresAt - 1 }]) {
      const sibling = await submit(change);
      expect((await store.get(sibling.id))?.contentDigest).not.toBe(current?.contentDigest);
      expect(await service.withdraw!(sibling.id)).toBe(true);
    }
    await root.decide(id, 1, 'approve', undefined, await reviewed(service, id));
    await store.update(id, ['approved'], { state: 'succeeded' });
    const deliver = vi.fn();
    const detach = root.attach(sessionId, {
      signal: new AbortController().signal,
      ready: () => true,
      run: vi.fn(),
      deliver,
    });
    await root.drain(sessionId);
    detach();
    expect(deliver).not.toHaveBeenCalled();
    expect((await store.get(id))?.deliveredAt).toBeUndefined();
  },
);

async function settlement(name = key.operationName, postgres = false) {
  const { db, service, store, root, request } = await setup(postgres);
  const grant = { ...key, operationName: name };
  const { id } = await service.submit({
    ...request,
    operation: { kind: 'grant', name },
    input: { ...request.input, grant },
  });
  const lookup = { ...grant, approvalId: id };
  const controller = new AbortController();
  const options = {
    service,
    keys: [lookup],
    signal: controller.signal,
    firstDeadlineAt: request.input.liveExpiresAt,
    liveFenceId: 'fence',
    revalidate: vi.fn(async () => true),
    dispatch: vi.fn(async () => 'done'),
  };
  const approve = async () => {
    await root.decide(id, 1, 'approve', undefined, await reviewed(service, id));
    await store.update(id, ['approved'], { state: 'running' });
    await service.mintHookGrant!({ ...lookup, operationKind: 'grant', expiresAt: options.firstDeadlineAt });
    await store.update(id, ['running'], { state: 'succeeded' });
  };
  return { controller, options, approve, id, db, service, store, request };
}

it.each(['live_desktop.high_impact_act', 'browse.click', 'live_desktop.high_impact_browse_act'])(
  'settles %s once and preserves terminal evidence on restart',
  async (name) => {
    const { options, approve, id, db, service } = await settlement(name);
    const observed = observeApprovalSettlement(options);
    await approve();
    expect(await observed).toEqual({ status: 'active', result: 'done' });
    expect(options.revalidate).toHaveBeenCalledTimes(2);
    expect(options.dispatch).toHaveBeenCalledTimes(1);
    await createApprovalStore({ database: db });
    expect(await service.grantDecisionStatus!(id)).toBe('spent');
    expect((await service.decisionStatus!(id))?.deliveredAt).toBeTypeOf('number');
    await observeApprovalSettlement(options);
    expect(options.dispatch).toHaveBeenCalledTimes(1);
  },
);

it.each(['before', 'after'])('reconciles abandoned spend %s dispatch as uncertain, never replays', async (when) => {
  const { options, approve, id, db, service, store } = await settlement();
  await approve();
  if (when === 'before') options.revalidate.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  else options.dispatch.mockRejectedValueOnce(new Error('lost acknowledgement'));
  expect(await observeApprovalSettlement(options)).toEqual({ status: 'uncertain' });
  await createApprovalStore({ database: db });
  expect(await service.grantDecisionStatus!(id)).toBe('uncertain');
  expect((await store.get(id))?.reason).toContain('uncertain');
  expect(await observeApprovalSettlement(options)).toEqual({ status: 'uncertain' });
  expect(options.dispatch).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
});

it('aborts pending waits and expires same-fence siblings, leaving foreign fences alone', async () => {
  const { options, controller, id, service, request } = await settlement();
  const sibling = await service.submit({
    ...request,
    input: { ...request.input, liveExpiresAt: options.firstDeadlineAt - 1 },
  });
  const foreign = await service.submit({ ...request, input: { ...request.input, liveFenceId: 'other' } });
  const waiting = observeApprovalSettlement(options);
  controller.abort();
  expect(await waiting).toEqual({ status: 'cancelled' });
  for (const current of [id, sibling.id]) expect(await service.grantDecisionStatus!(current)).toBe('cancelled');
  expect(await service.grantDecisionStatus!(foreign.id)).toBe('pending');
  expect(options.dispatch).not.toHaveBeenCalled();
});

it('persists a PostgreSQL-safe Live grant and recovers lost dispatch acknowledgement on PGlite', async () => {
  const { options, approve, id, db, service } = await settlement('browse.click', true);
  await approve();
  options.dispatch.mockRejectedValueOnce(new Error('lost acknowledgement'));
  expect(await observeApprovalSettlement(options)).toEqual({ status: 'uncertain' });
  await createApprovalStore({ database: db });
  expect(await service.grantDecisionStatus!(id)).toBe('uncertain');
  expect(options.dispatch).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  'keeps Live activation and action details out of durable approvals (PostgreSQL: %s)',
  async (postgres) => {
    const { service, db, root } = await setup(postgres);
    const { PoServerScope } = await import('@agimon-ai/po-core/serverPlugin');
    const { PO_APPROVAL_CONTRACT } = await import('@agimon-ai/po-core/approval');
    const { LIVE_ACTIVATION_CONTEXT_CONTRACT } = await import('@agimon-ai/po-core/liveDesktop');
    // Exercise the real sibling producers without runtime package dependencies.
    const { createLiveDesktop } = await vi.importActual<{
      createLiveDesktop(options: unknown): {
        service: { requestActivation(input: unknown, signal: AbortSignal): Promise<{ approvalId: string }> };
        privateDetails(
          id: string,
          action: (id: string) => unknown,
          viewer: { connectionId: string; channel: 'web' | 'phone' },
        ): Promise<Record<string, unknown> | undefined>;
        dispose(): void;
      };
    }>('../../../../../modes/po-computer-use/src/services/liveDesktop/index.ts');
    const { settleAction } = await vi.importActual<{
      settleAction(
        fence: unknown,
        path: string,
        kind: string,
        action: unknown,
        dispatch: () => Promise<void>,
      ): Promise<unknown>;
    }>('../../../../../modes/po-voice/src/services/liveSessionRouter/settlement.ts');
    const scope = await PoServerScope.open('session');
    await scope.bind(PO_APPROVAL_CONTRACT, service);
    await scope.bind(LIVE_ACTIVATION_CONTEXT_CONTRACT, {
      read: () => ({
        provider: 'fixture',
        model: 'mock',
        billingSource: 'fixture',
        connectionId: 'connection',
        activationId: 'activation',
        sessionIncarnation: 'session',
        mediaLeaseId: 'lease',
        routeGeneration: 1,
        mediaGeneration: 1,
      }),
      subscribe: () => () => {},
    });
    const capabilities = { vision: true, control: true, hybridInput: false };
    const target = {
      windowId: '17',
      windowTitle: 'SECRET-WINDOW',
      applicationName: 'SECRET-APP',
      bundleId: 'fixture.app',
      processId: 42,
    };
    const noop = () => {};
    const live = createLiveDesktop({
      sessionId,
      scope,
      broker: {},
      activate: noop,
      warn: noop,
      enabled: () => true,
      desktop: {
        subscribeFrames: noop,
        subscribeControlEvents: noop,
        targets: async () => [target],
        policy: { enabled: true, liveDesktop: { ...capabilities, enabled: true, cursorSpeed: 'slow' } },
      },
    });
    onTestFinished(() => live.dispose());
    const controller = new AbortController();
    const { approvalId } = await live.service.requestActivation(
      {
        target: { scope: 'window', windowId: '17' },
        durationMinutes: 5,
        capabilities,
        reason: 'SECRET-REASON',
        retention: 'ephemeral',
      },
      controller.signal,
    );
    const { createComputerUseApi } = await vi.importActual<{
      createComputerUseApi(options: unknown): { fetch(req: Request): Promise<Response>; close(): void };
    }>('../../../../../modes/po-computer-use/src/services/computerUseApi/index.ts');
    const { createComputerUseChannel } = await vi.importActual<{
      createComputerUseChannel(): import('@agimon-ai/po-core/hubChannel').PoHubChannel;
    }>('../../../../../modes/po-computer-use/src/services/webComputerUseChannel/index.ts');
    const channel = createComputerUseChannel();
    const publish = vi.fn(),
      publishToConnection = vi.fn();
    const directEvents = { publish: noop, subscribe: () => noop, close: noop };
    const api = createComputerUseApi({ sessionId, hubToken: 'hub', directEvents, privateDetails: live.privateDetails });
    const address = { sessionId, cwd: '/repo' };
    const source = channel.start({
      publish,
      publishToConnection,
      directEvents,
      onNotice: vi.fn(),
      requestSessionApi: async (
        _scope: { sessionId: string },
        request: { method: string; path: string; body?: string },
      ) =>
        api.fetch(
          new Request('http://local' + request.path, {
            method: request.method,
            headers: { authorization: 'Bearer hub' },
            body: request.body,
          }),
        ),
    } as never);
    source.sessionAdded?.(address);
    onTestFinished(() => {
      source.close();
      api.close();
    });
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    const phone = { connectionId: 'phone-1', interactiveChannel: 'phone' as const, hostOwnerVerified: true };
    const desktop = {
      connectionId: 'desktop-1',
      interactiveChannel: 'web' as const,
      hostOwnerVerified: true,
      desktopAuthorized: true,
    };
    const cmd = { action: 'live_details', approvalId };
    channel.receive?.(address, cmd, { ...desktop, desktopAuthorized: false });
    channel.receive?.(address, cmd, { ...phone, hostOwnerVerified: false });
    channel.receive?.(address, cmd, { ...phone, canInteract: () => false });
    channel.receive?.(address, { ...cmd, connectionId: phone.connectionId }, phone);
    for (const owner of [phone, desktop]) channel.receive?.(address, cmd, owner);
    await vi.waitFor(() => expect(publishToConnection).toHaveBeenCalledTimes(2));
    const receipt = (id: string) => publishToConnection.mock.calls.find(([to]) => to === id)?.[2].liveDetails.details;
    for (const viewer of [phone, desktop])
      expect(receipt(viewer.connectionId)).toMatchObject({
        revision: 1,
        liveReviewId: expect.any(String),
        target,
        reason: 'SECRET-REASON',
      });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('SECRET-');
    const review = receipt(phone.connectionId).liveReviewId;
    const context = {
      connectionId: phone.connectionId,
      channel: phone.interactiveChannel,
      hostOwner: true,
      liveReviewId: review,
    };
    for (const forged of [
      { liveReviewId: undefined },
      { liveReviewId: 'forged' },
      { hostOwner: false },
      { channel: undefined },
      { connectionId: desktop.connectionId, channel: desktop.interactiveChannel },
      { signal: AbortSignal.abort() },
      { scopedRelay: true },
    ])
      await expect(root.decide(approvalId, 1, 'approve', undefined, { ...context, ...forged })).rejects.toThrow();
    await expect(root.decide(approvalId, 2, 'approve', undefined, context)).rejects.toThrow();
    const owner = postgres ? desktop : phone;
    await root.decide(approvalId, 1, 'approve', undefined, {
      hostOwner: true,
      channel: owner.interactiveChannel,
      connectionId: owner.connectionId,
      liveReviewId: receipt(owner.connectionId).liveReviewId,
    });
    channel.receive?.(address, cmd, phone);
    await vi.waitFor(() => expect(publishToConnection.mock.calls[2]?.[2].liveDetails.details).toBeNull());
    const start = await db.connection.get(
      'SELECT * FROM agimon_ai_po_approva_e6c1ec47_requests WHERE id = ?',
      approvalId,
    );
    expect(JSON.stringify(start)).toContain('digest');
    expect(JSON.stringify(start)).not.toContain('SECRET-');
    expect(JSON.stringify(start)).not.toContain(review);
    const submit = vi.spyOn(service, 'submit');
    const settled = settleAction(
      {
        service,
        sessionId,
        liveFenceId: 'privacy-fence',
        firstDeadlineAt: Date.now() + 55000,
        signal: controller.signal,
        revalidate: async () => true,
      },
      'computer',
      'type',
      [
        { target, targetLabel: 'SECRET-LABEL' },
        { kind: 'type', text: 'SECRET-INPUT' },
      ],
      async () => {
        throw new Error('Not approved');
      },
    );
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());
    const { id } = await submit.mock.results[0]!.value;
    const row = await db.connection.get('SELECT * FROM agimon_ai_po_approva_e6c1ec47_requests WHERE id = ?', id);
    expect(JSON.stringify(row)).toContain('po-live-pin-v1:');
    expect(JSON.stringify(row)).not.toContain('SECRET-');
    const viewer = { connectionId: phone.connectionId, channel: phone.interactiveChannel };
    const action = { kind: 'type', text: 'SECRET-INPUT' };
    const pending = {
      target,
      recipient: { target, targetLabel: 'SECRET-LABEL' },
      role: 'AXTextField',
      label: 'SECRET-LABEL',
      action,
    };
    expect(
      await live.privateDetails(id, () => ({ ...pending, action: { ...action, text: 'changed' } }), viewer),
    ).toBeUndefined();
    const details = await live.privateDetails(id, () => pending, viewer);
    expect(details).toMatchObject({ target, label: 'SECRET-LABEL', action });
    pending.label = 'changed';
    await expect(
      root.decide(id, 1, 'approve', undefined, { ...context, liveReviewId: String(details?.liveReviewId) }),
    ).rejects.toThrow();
    controller.abort();
    await settled;
    expect(await live.privateDetails(id, () => pending, viewer)).toBeUndefined();
  },
);
