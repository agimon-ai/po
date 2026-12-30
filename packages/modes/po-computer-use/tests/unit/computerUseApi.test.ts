import type { PoDirectEventBus, PoComputerUsePolicyEvent } from '@agimon-ai/po-core/hubChannel';
import type { LiveDesktopEpoch } from '@agimon-ai/po-core/liveDesktop';
import { PO_API_CALLER_LOCALITY_HEADER, PO_API_CALLER_STEP_UP_HEADER } from '@agimon-ai/po-core/packageApi';
import { Effect } from 'effect';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { apiContracts } from '../../src/schemas/apiContracts';
import {
  createComputerUseApi as createComputerUseApiImpl,
  type ComputerUseApiOptions,
  observationOptions,
} from '../../src/services/computerUseApi';
import { COMPUTER_USE_ROUTES, type ComputerUseAccess } from '../../src/types/computerUseApi';

const internal = { authorization: 'Bearer internal' };
const hub = { authorization: 'Bearer hub' };
const local = {
  'x-po-desktop': 'native-proof',
  [PO_API_CALLER_LOCALITY_HEADER]: 'local',
  [PO_API_CALLER_STEP_UP_HEADER]: 'not-required',
};
const request = (route: string, method: 'GET' | 'POST' | 'DELETE', headers: Record<string, string>, value?: unknown) =>
  new Request(`http://host${route}`, {
    method,
    headers,
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });

let approvalCounter = 0;
const activate = (
  broker: ReturnType<typeof createComputerUseApiImpl>,
  value: { target: Record<string, unknown>; traceConsent?: boolean; access?: readonly ComputerUseAccess[] },
  approvalId = `approval-${(approvalCounter += 1)}`,
) => broker.activateApproved(approvalId, value.target, value.access ?? ['see', 'control'], value.traceConsent === true);

const testDirectEvents: PoDirectEventBus = {
  publish: () => undefined,
  subscribe: () => () => undefined,
  close: () => undefined,
};
const createComputerUseApi = (
  options: Omit<ComputerUseApiOptions, 'directEvents'> & { directEvents?: PoDirectEventBus } = {},
) =>
  createComputerUseApiImpl({
    directEvents: testDirectEvents,
    desktop: {
      available: true,
      authorize: (headers) => headers.get('x-po-desktop') === 'native-proof',
      claim: () => undefined,
      claimApproved: () => undefined,
      subscribe: () => () => undefined,
    },
    ...options,
  });

describe('computer-use request broker', () => {
  async function inputFixture(
    target: Record<string, unknown> | null = { bundleId: 'com.example.fixture', windowId: '42' },
    withProfile = true,
    sealAcknowledged = true,
    access?: readonly ComputerUseAccess[],
  ) {
    const controller = new AbortController();
    const snapshot = { env: { NAME: 'Ada', EMPTY: '' }, generation: 1, signal: controller.signal };
    const resolveInputSecret = vi.fn(async () => 'private-computer-sentinel');
    const profile = { readSelection: () => snapshot, resolveInputSecret };
    const broker = createComputerUseApi({
      directEvents: {
        ...testDirectEvents,
        publish: (_type, _session, payload) => {
          if (!(payload as { controlPending?: boolean }).controlPending) return;
          void broker.fetch(request(COMPUTER_USE_ROUTES.hubControlNext, 'GET', hub)).then(async (response) => {
            const control = (await response.json()) as { id: string; payload: { minEpoch: number } } | null;
            if (!control) return;
            await broker.fetch(
              request(COMPUTER_USE_ROUTES.hubControlComplete, 'POST', hub, {
                id: control.id,
                result: { event: sealAcknowledged ? 'seal_ack' : 'seal', epoch: control.payload.minEpoch },
              }),
            );
          });
        },
      },
      internalToken: 'internal',
      hubToken: 'hub',
      profileRuntime: () => (withProfile ? profile : undefined),
    });
    activate(broker, { target: target ?? { scope: 'desktop' }, access });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'grant-1', expiresAt: Date.now() + 60_000, target },
      }),
    );
    const act = (value: string, signal?: AbortSignal) =>
      broker.fetch(
        new Request('http://host/agent/action', {
          method: 'POST',
          headers: internal,
          body: JSON.stringify({ kind: 'set_value', snapshotId: 'snapshot-1', elementRef: 'field-1', value }),
          signal,
        }),
      );
    const next = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return (await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubNext, 'GET', hub))).json()) as {
        id: string;
        payload: Record<string, unknown>;
      };
    };
    const complete = (id: string, result: unknown = { applied: true }) =>
      broker.fetch(request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, { id, result }));
    return { broker, act, next, complete, resolveInputSecret, snapshot, controller };
  }

  it('binds key_press to one observed input, without trimming or replay', async () => {
    const f = await inputFixture({ scope: 'desktop' });
    const action = { kind: 'key_press', key: 'Enter', snapshotId: 's', elementRef: 'bar', text: 'test query' };
    const send = (input: unknown) => f.broker.fetch(request('/agent/action', 'POST', internal, input));
    try {
      expect((await send(action)).status).toBe(409);
      const reading = f.broker.fetch(request('/agent/observe', 'POST', internal));
      await f.complete((await f.next()).id, {
        snapshotId: 's',
        bundleId: 'desktop',
        elements: [
          {
            ref: 'bar',
            role: 'AXTextField',
            focused: true,
            enabled: true,
            secure: false,
            value: action.text,
            actions: ['key_press'],
          },
        ],
      });
      expect((await reading).ok).toBe(true);
      expect((await send({ ...action, key: undefined })).status).toBe(400);
      expect((await send({ ...action, value: action.text })).status).toBe(400);
      expect((await send({ ...action, text: action.text + ' ' })).status).toBe(409);
      const response = send(action);
      const pending = await f.next();
      expect(pending.payload).toEqual(action);
      await f.complete(pending.id);
      expect((await response).ok).toBe(true);
      expect((await send(action)).status).toBe(409);
    } finally {
      f.broker.close();
    }
  });

  it('admits fullscreen only on a desktop control grant and forwards the exact directional action', async () => {
    for (const desktop of [true, false]) {
      const f = await inputFixture(desktop ? { scope: 'desktop' } : undefined);
      try {
        for (const kind of ['enter_fullscreen', 'exit_fullscreen']) {
          const action = { kind, snapshotId: 'snapshot-1', elementRef: 'window' };
          const response = f.broker.fetch(request('/agent/action', 'POST', internal, action));
          if (desktop) {
            const pending = await f.next();
            expect(pending.payload).toEqual(action);
            await f.complete(pending.id);
          }
          expect((await response).status).toBe(desktop ? 200 : 403);
        }
      } finally {
        f.broker.close();
      }
    }
  });

  it('refuses every action when the person approved seeing only, before a secret is read', async () => {
    const { broker, act, next, resolveInputSecret } = await inputFixture(undefined, true, true, ['see']);
    expect(broker.state()).toMatchObject({ phase: 'active', access: ['see'] });
    for (const value of ['plain', '{{ secrets.NAME }}']) {
      const response = await act(value);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining('approved seeing only') });
    }
    expect(resolveInputSecret).not.toHaveBeenCalled();
    expect(await next()).toBeNull();
    broker.close();
  });

  it('applies nested policy revocation only to the named session and grant', async () => {
    let notify!: (event: PoComputerUsePolicyEvent) => void;
    const unsubscribe = vi.fn();
    const broker = createComputerUseApi({
      hubToken: 'hub',
      sessionId: 'local',
      desktop: {
        available: true,
        authorize: () => false,
        claim: () => undefined,
        claimApproved: () => undefined,
        subscribe: () => () => undefined,
        subscribePolicy: (listener) => {
          notify = listener;
          return unsubscribe;
        },
      },
    });
    activate(broker, { target: { scope: 'desktop' } });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'current', expiresAt: Date.now() + 60000 },
      }),
    );
    const policy = {
      enabled: true,
      liveDesktop: {
        enabled: false,
        vision: false,
        control: false,
        hybridInput: false,
        defaultRetention: 'ephemeral',
        cursorSpeed: 'normal',
      },
    } as const;
    const before = broker.state();
    notify({ policy });
    notify({
      policy,
      revokedGrants: [
        { sessionId: 'other', grantId: 'current', reason: 'policy' },
        { sessionId: 'local', grantId: 'previous', reason: 'policy' },
      ],
    });
    expect(broker.state()).toEqual(before);
    notify({ policy, revokedGrants: [{ sessionId: 'local', grantId: 'current', reason: 'policy' }] });
    expect(broker.state().phase).toBe('stopping');
    broker.close();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
  it('validates error details and reconciles only a claimed pre-execution refusal, never replaying it', async () => {
    const f = await inputFixture();
    const first = f.act('plain');
    const { id } = await f.next();
    const refuse = (details: unknown) =>
      f.broker.fetch(
        request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, {
          id,
          error: 'fence refused',
          code: 'stale_request',
          details,
        }),
      );
    for (const details of [
      null,
      {},
      { preExecution: false },
      { preExecution: true, extra: true },
      ...[0, -1, 1.2, '1', 2 ** 53].map((authoritativeNextSequence) => ({
        preExecution: true,
        authoritativeNextSequence,
      })),
    ])
      expect((await refuse(details)).status).toBe(400);
    expect((await refuse({ preExecution: true, authoritativeNextSequence: 1 })).status).toBe(200);
    expect((await first).status).toBe(502);
    expect(await f.next()).toBeNull();
    const second = f.act('new');
    const pending = await f.next();
    expect(pending).toMatchObject({ sequence: 1 });
    expect(pending.id).not.toBe(id);
    await f.complete(pending.id);
    expect((await second).ok).toBe(true);
    f.broker.close();
  });
  it('keeps the Live approval submission endpoint authenticated, strict and unavailable until approval wiring', async () => {
    const broker = createComputerUseApi({ hubToken: 'hub', internalToken: 'internal' });
    const submit = (proposal: unknown, headers = hub) =>
      broker.fetch(request(COMPUTER_USE_ROUTES.hubRequestLiveActivation, 'POST', headers, proposal));
    const proposal = {
      target: { scope: 'display', displayId: 12 },
      durationMinutes: 15,
      retention: 'record',
      capabilities: { vision: true, control: false, hybridInput: false },
      reason: 'Review slides',
    };
    expect((await submit(proposal, internal)).status).toBe(404);
    expect((await submit(proposal)).status).toBe(503);
    for (const extra of [
      { reason: ' ' },
      { capabilities: { vision: true, control: true, hybridInput: false } },
      { capabilities: { vision: true, control: true, hybridInput: true } },
      { durationMinutes: 4 },
      { target: { scope: 'desktop' } },
      { recordingAudio: 'all' },
      { capabilities: { vision: true, control: false, hybridInput: true } },
    ])
      expect((await submit({ ...proposal, ...extra })).status).toBe(400);
    expect(broker.state().phase).toBe('inactive');
    broker.close();
  });

  it('admits one action and releases one claim even when consumers race and cancellation wins', async () => {
    const f = await inputFixture();
    const abort = new AbortController();
    try {
      const action = f.act('example', abort.signal);
      const [first, second] = await Promise.all([f.next(), f.next()]);
      expect(first.id).toBeTruthy();
      expect(second).toBeNull();
      expect((await f.act('blocked')).status).toBe(409);
      abort.abort();
      expect((await action).status).toBe(502);
      expect((await f.complete(first.id)).status).toBe(409);
      expect(f.broker.state().phase).toBe('active');
      expect(await f.next()).toBeNull();
    } finally {
      f.broker.close();
    }
  });

  it('renders Liquid and legacy profile env privately for every broker caller', async () => {
    const f = await inputFixture({ scope: 'desktop' });
    try {
      for (const template of ['{{ env.NAME }}{{ env.EMPTY }}', '${env.NAME}']) {
        const response = f.act(template);
        const pending = await f.next();
        expect(pending.payload).toEqual({
          kind: 'set_value',
          snapshotId: 'snapshot-1',
          elementRef: 'field-1',
          value: 'Ada',
        });
        await f.complete(pending.id);
        expect((await response).status).toBe(200);
      }
      expect(f.resolveInputSecret).not.toHaveBeenCalled();
    } finally {
      f.broker.close();
    }
  });

  it('fails before any secret lookup when a legacy capture participant does not acknowledge the seal', async () => {
    const f = await inputFixture(undefined, true, false);
    try {
      const participant = vi.fn(async (value: LiveDesktopEpoch) => value);
      await f.broker.live.registerSealParticipant(participant);
      expect((await f.act('{{ secrets.TOKEN }}')).status).toBe(400);
      expect(participant).toHaveBeenCalledWith({ grantId: 'grant-1', epoch: 1 });
      expect(f.resolveInputSecret).not.toHaveBeenCalled();
      expect(await f.next()).toBeNull();
      expect(f.broker.state().phase).toBe('active');
    } finally {
      f.broker.close();
    }
  });
  it('delivers aliases only to a native-confirmed window app and seals all subsequent observations', async () => {
    const f = await inputFixture();
    try {
      const action = f.broker
        .sessionClient()
        .act({ kind: 'set_value', snapshotId: 'snapshot-1', elementRef: 'field-1', value: '{{ secrets.TOKEN }}' });
      const pending = await f.next();
      expect(f.resolveInputSecret).toHaveBeenCalledWith('TOKEN', {
        surface: 'computer',
        target: 'com.example.fixture',
        signal: expect.any(AbortSignal),
      });
      expect(pending.payload).toMatchObject({
        value: 'private-computer-sentinel',
        sensitiveBundleId: 'com.example.fixture',
      });
      await f.complete(pending.id, { value: 'private-computer-sentinel', screenshot: { data: 'secret-image' } });
      expect(await action).toEqual({ applied: true });
      expect((await f.broker.fetch(request(COMPUTER_USE_ROUTES.agentObserve, 'POST', internal))).status).toBe(409);
      await expect(f.broker.sessionClient().observe()).rejects.toThrow('sealed');
      expect(JSON.stringify(f.broker.state())).not.toContain('private-computer-sentinel');
    } finally {
      f.broker.close();
    }
  });

  it('refuses secret input without native-confirmed app ownership or a profile', async () => {
    for (const target of [null, { scope: 'desktop' }, { windowId: '42' }]) {
      const f = await inputFixture(target);
      try {
        expect((await f.act('{{ secrets.TOKEN }}')).status).toBe(400);
        expect(f.resolveInputSecret).not.toHaveBeenCalled();
        expect(await f.next()).toBeNull();
      } finally {
        f.broker.close();
      }
    }
  });

  it('refuses unresolved env and secrets when the profile runtime is missing', async () => {
    const f = await inputFixture(undefined, false);
    try {
      for (const value of ['{{ env.NAME }}', '{{ secrets.TOKEN }}']) expect((await f.act(value)).status).toBe(400);
      expect(f.resolveInputSecret).not.toHaveBeenCalled();
      expect(await f.next()).toBeNull();
    } finally {
      f.broker.close();
    }
  });

  it('rejects malformed templates, missing env and injected private transport fields before dispatch', async () => {
    const f = await inputFixture();
    try {
      for (const value of [
        '{{ secrets.TOKEN | upcase }}',
        '{{ env.MISSING }}',
        '{{ secrets["TOKEN"] }}',
        '{% assign x = secrets.TOKEN %}',
      ]) {
        expect((await f.act(value)).status).toBe(400);
        expect(await f.next()).toBeNull();
      }
      expect(f.resolveInputSecret).not.toHaveBeenCalled();
      expect(
        (
          await f.broker.fetch(
            request(COMPUTER_USE_ROUTES.agentAction, 'POST', internal, {
              kind: 'set_value',
              snapshotId: 's',
              elementRef: 'e',
              value: 'literal',
              sensitiveBundleId: 'com.other.app',
            }),
          )
        ).status,
      ).toBe(400);
    } finally {
      f.broker.close();
    }
  });

  it('does not dispatch late values after profile change, cancellation or grant shutdown, and serializes resolution', async () => {
    for (const invalidation of ['profile', 'cancel', 'stop'] as const) {
      const f = await inputFixture();
      let finish!: (value: string) => void;
      f.resolveInputSecret.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      try {
        const controller = new AbortController();
        const action = f.act('{{ secrets.TOKEN }}', controller.signal);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect((await f.broker.fetch(request(COMPUTER_USE_ROUTES.agentObserve, 'POST', internal))).status).toBe(409);
        expect((await f.act('literal')).status).toBe(409);
        if (invalidation === 'profile') f.snapshot.generation += 1;
        else if (invalidation === 'cancel') controller.abort();
        else await f.broker.sessionClient().stop();
        finish('private-computer-sentinel');
        expect((await action).status).toBe(400);
        expect(await f.next()).toBeNull();
      } finally {
        f.broker.close();
      }
    }
  });

  it('never returns secret-bearing resolver errors or native failure payloads', async () => {
    const f = await inputFixture();
    try {
      f.resolveInputSecret.mockRejectedValueOnce(new Error('private-computer-sentinel'));
      const failed = await f.act('{{ secrets.TOKEN }}');
      expect(await failed.text()).not.toContain('private-computer-sentinel');
      const action = f.act('{{ secrets.TOKEN }}');
      const pending = await f.next();
      await f.broker.fetch(
        request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, { id: pending.id, error: 'private-computer-sentinel' }),
      );
      expect(await (await action).text()).not.toContain('private-computer-sentinel');
    } finally {
      f.broker.close();
    }
  });
  it('activates only through an approved operation: single-use, claimed and frozen to the approval', () => {
    const claimApproved = vi.fn();
    const broker = createComputerUseApi({
      internalToken: 'internal',
      hubToken: 'hub',
      desktop: {
        available: true,
        authorize: () => false,
        claim: () => undefined,
        claimApproved,
        subscribe: () => () => undefined,
      },
    });
    expect(() => broker.activateApproved('', { scope: 'desktop' }, ['see'], false)).toThrow();
    expect(claimApproved).not.toHaveBeenCalled();
    broker.close();
    for (const approvalId of ['a-1', 'a-2']) {
      const each = createComputerUseApi({
        desktop: {
          available: true,
          authorize: () => false,
          claim: () => undefined,
          claimApproved,
          subscribe: () => () => undefined,
        },
      });
      const view = each.activateApproved(approvalId, { scope: 'desktop' }, ['see'], false);
      expect(view).toMatchObject({ phase: 'awaiting_confirmation', target: { scope: 'desktop' } });
      expect(view).not.toHaveProperty('durationMs');
      expect(claimApproved).toHaveBeenLastCalledWith(approvalId);
      each.close();
    }
  });

  it('records an approval caller on the activation and refuses to reuse an approval', async () => {
    const broker = createComputerUseApi({ internalToken: 'internal', hubToken: 'hub' });
    const view = activate(broker, { target: { scope: 'desktop' } }, 'approval-x');
    expect(view.phase).toBe('awaiting_confirmation');
    const activation = await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub))).json();
    const schema = apiContracts.http.find((entry) => entry.path === COMPUTER_USE_ROUTES.hubActivation)!.responses['200']
      .schema as TSchema;
    expect(Value.Check(schema, activation)).toBe(true);
    expect(activation).toMatchObject({
      target: { scope: 'desktop' },
      confirmedAt: expect.any(Number),
      caller: { locality: 'approval', approvalId: 'approval-x' },
    });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { error: 'Desktop unavailable' }));
    expect(() => activate(broker, { target: { scope: 'desktop' } }, 'approval-x')).toThrow(/already been used/u);
    expect(activate(broker, { target: { scope: 'desktop' } }, 'approval-y').phase).toBe('awaiting_confirmation');
    broker.close();
  });

  it('refuses activation without a claimApproved Desktop, while disabled, or while busy', () => {
    const value = { target: { scope: 'desktop' } };
    const withDesktop = (desktop: Record<string, unknown> | undefined) =>
      createComputerUseApi({
        desktop: desktop && {
          available: true,
          authorize: () => false,
          claim: () => undefined,
          subscribe: () => () => undefined,
          ...desktop,
        },
      } as never);
    const none = createComputerUseApiImpl({ directEvents: testDirectEvents });
    expect(() => activate(none, value)).toThrow(/unavailable/u);
    const noClaim = withDesktop({});
    expect(() => activate(noClaim, value)).toThrow(/unavailable/u);
    const disabled = withDesktop({ enabled: false, claimApproved: () => undefined });
    expect(() => activate(disabled, value)).toThrow(/unavailable/u);
    const busy = withDesktop({ claimApproved: () => undefined });
    activate(busy, value);
    expect(() => activate(busy, value)).toThrow(/busy/u);
    for (const broker of [none, noClaim, disabled, busy]) broker.close();
  });

  it('exposes no HTTP activation route: POST, GET and DELETE /activate are all unknown', async () => {
    const broker = createComputerUseApi({ internalToken: 'internal', hubToken: 'hub' });
    expect(COMPUTER_USE_ROUTES).not.toHaveProperty('activate');
    const body = { confirmed: true, target: { scope: 'desktop' } };
    for (const headers of [local, {}, internal, hub])
      for (const method of ['POST', 'GET', 'DELETE'] as const) {
        const response = await broker.fetch(
          request('/activate', method, headers, method === 'POST' ? body : undefined),
        );
        expect(response.status).toBe(404);
      }
    expect(broker.state()).toMatchObject({ phase: 'inactive', revision: 0 });
    broker.close();
  });

  it('lets the hub request a stop of a pending or active activation through hubRequestStop', async () => {
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    const broker = createComputerUseApi({ internalToken: 'internal', hubToken: 'hub' });
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.hubRequestStop, 'POST', internal))).status).toBe(404);
    activate(broker, value, 'pending');
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.hubRequestStop, 'POST', hub))).status).toBe(202);
    expect(broker.state().phase).toBe('stopping');
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub));
    expect(broker.state().phase).toBe('inactive');

    activate(broker, value, 'active');
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { host: { grantId: 'g', expiresAt: Date.now() + 60_000 } }),
    );
    expect(broker.state().phase).toBe('active');
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.hubRequestStop, 'POST', hub))).status).toBe(202);
    expect(broker.state().phase).toBe('stopping');
    broker.close();
  });

  it('keeps a late Desktop grant available only for cleanup if stopped during activation', async () => {
    const broker = createComputerUseApi({ internalToken: 'internal', hubToken: 'hub' });
    activate(broker, { target: { scope: 'desktop' } }, 'late');
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubRequestStop, 'POST', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'late-grant', expiresAt: Date.now() + 300_000 },
      }),
    );
    expect(broker.state().phase).toBe('stopping');
    const authorization = await broker.fetch(request(COMPUTER_USE_ROUTES.hubAuthorization, 'GET', hub));
    expect(await authorization.json()).toMatchObject({ grantId: 'late-grant' });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { stoppedGrantId: 'late-grant' }));
    expect(broker.state().phase).toBe('inactive');
    broker.close();
  });

  it('reads recordings with separate approved authority while actions are disabled and rejects revocation', async () => {
    let allowed = true;
    const fetchRecording = vi.fn(async () => new Response('movie', { status: 206 }));
    const broker = createComputerUseApi({
      desktop: {
        available: true,
        enabled: false,
        authorize: () => false,
        authorizeRecording: () => allowed,
        fetchRecording,
        claim() {},
        subscribe: () => () => undefined,
      },
    });
    const url = 'http://host/artifact?artifactId=opaque&offset=0';
    expect((await broker.fetch(new Request(url))).status).toBe(206);
    allowed = false;
    expect((await broker.fetch(new Request(url))).status).toBe(404);
    expect(fetchRecording).toHaveBeenCalledTimes(1);
    broker.close();
  });
  it('publishes lifecycle state changes through the direct event bus', async () => {
    const publish = vi.fn();
    const broker = createComputerUseApi({
      sessionId: 's1',
      directEvents: { publish, subscribe: () => () => undefined, close: () => undefined },
    });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };

    activate(broker, value);

    expect(publish).toHaveBeenCalledWith(
      'computer_use_state',
      's1',
      expect.objectContaining({ sessionId: 's1', phase: 'awaiting_confirmation', revision: 1 }),
    );
  });
  it('freezes trace consent into the activation only for an explicitly consented window', async () => {
    const frozen = async (value: Parameters<typeof activate>[1]) => {
      const broker = createComputerUseApi({ sessionId: 's1', internalToken: 'internal', hubToken: 'hub' });
      activate(broker, value);
      return (await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub))).json()) as {
        traceConsent: boolean;
      };
    };
    const window = { windowId: 'w1', bundleId: 'app.fixture' };
    expect((await frozen({ target: window, traceConsent: true })).traceConsent).toBe(true);
    expect((await frozen({ target: window })).traceConsent).toBe(false);
    expect((await frozen({ target: { scope: 'desktop' }, traceConsent: true })).traceConsent).toBe(false);
  });
  it('separates agent and hub routes with context tokens', async () => {
    const broker = createComputerUseApi({ sessionId: 's1', internalToken: 'internal', hubToken: 'hub' });
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.agentState, 'GET', hub))).status).toBe(404);
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.hubState, 'GET', internal))).status).toBe(404);
  });

  it('keeps access without an expiry until it is stopped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const broker = createComputerUseApi({ internalToken: 'internal', hubToken: 'hub' });
    try {
      activate(broker, { target: { scope: 'desktop' } });
      await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
      await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { host: { grantId: 'grant-1' } }));
      expect(broker.state().phase).toBe('active');
      expect(broker.state()).not.toHaveProperty('expiresAt');
      await vi.advanceTimersByTimeAsync(45 * 60_000);
      expect(broker.state().phase).toBe('active');
      await broker.fetch(request(COMPUTER_USE_ROUTES.hubRequestStop, 'POST', hub));
      expect(broker.state().phase).toBe('stopping');
    } finally {
      broker.close();
      vi.useRealTimers();
    }
  });

  it('keeps grantId opaque after an approved activation', async () => {
    const broker = createComputerUseApi({ sessionId: 's1', internalToken: 'internal', hubToken: 'hub' });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    const accepted = activate(broker, value);
    expect(accepted).toMatchObject({ phase: 'awaiting_confirmation', target: value.target });

    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'secret-grant', expiresAt: Date.now() + 60_000 },
      }),
    );
    expect(JSON.stringify(broker.state())).not.toContain('secret-grant');
  });

  it('enforces one live request and monotonic act sequences starting at one', async () => {
    const broker = createComputerUseApi({ sessionId: 's1', internalToken: 'internal', hubToken: 'hub' });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    activate(broker, value);
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'grant-1', expiresAt: Date.now() + 60_000 },
      }),
    );

    expect(
      (
        await broker.fetch(
          request(COMPUTER_USE_ROUTES.agentAction, 'POST', internal, {
            kind: 'press',
            snapshotId: 'snapshot-1',
            elementRef: 'button-1',
            x: 10,
          }),
        )
      ).status,
    ).toBe(400);
    const action = broker.fetch(
      request(COMPUTER_USE_ROUTES.agentAction, 'POST', internal, {
        kind: 'press',
        snapshotId: 'snapshot-1',
        elementRef: 'button-1',
      }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.agentObserve, 'POST', internal, {}))).status).toBe(409);
    const pending = (await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubNext, 'GET', hub))).json()) as {
      id: string;
      grantId: string;
      sequence: number;
    };
    expect(pending).toMatchObject({ grantId: 'grant-1', sequence: 1 });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, { id: pending.id, result: { ok: true } }));
    expect(await (await action).json()).toEqual({ ok: true });

    for (const [sequence, semantic] of [
      [2, { kind: 'focus', snapshotId: 'snapshot-2', elementRef: 'field-1' }],
      [3, { kind: 'set_value', snapshotId: 'snapshot-3', elementRef: 'field-1', value: 'value' }],
      [
        4,
        {
          kind: 'scroll',
          snapshotId: 'snapshot-4',
          elementRef: 'list-1',
          direction: 'down',
          amount: 'page',
        },
      ],
      [5, { kind: 'expand', snapshotId: 'snapshot-5', elementRef: 'row-1' }],
      [6, { kind: 'select', snapshotId: 'snapshot-6', elementRef: 'menu-1', value: 'Two' }],
      [7, { kind: 'type', snapshotId: 'snapshot-7', elementRef: 'field-1', text: 'hi' }],
      [8, { kind: 'scroll', snapshotId: 'snapshot-8', elementRef: 'list-1', direction: 'up', amount: 40 }],
    ] as const) {
      const pendingAction = broker.fetch(request(COMPUTER_USE_ROUTES.agentAction, 'POST', internal, semantic));
      await new Promise<void>((resolve) => setImmediate(resolve));
      const next = (await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubNext, 'GET', hub))).json()) as {
        id: string;
        sequence: number;
      };
      expect(next.sequence).toBe(sequence);
      await broker.fetch(request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, { id: next.id, result: {} }));
      expect((await pendingAction).status).toBe(200);
    }
  });

  it('records Desktop activation failure', async () => {
    const broker = createComputerUseApi({ hubToken: 'hub' });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    expect(broker.state()).toMatchObject({ phase: 'inactive', revision: 0 });

    activate(broker, value);
    expect(() => activate(broker, value)).toThrow(/busy/u);
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { error: 'Desktop unavailable' }));
    expect(broker.state()).toMatchObject({
      phase: 'failed',
      failure: { code: 'desktop_unavailable', message: 'Desktop unavailable' },
    });
  });

  it('drains a recording already approved when shutdown races the native activation receipt', async () => {
    const broker = createComputerUseApi({ hubToken: 'hub' });
    activate(broker, { target: { scope: 'desktop' }, access: ['see', 'record'] });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.sessionClient().stop();
    const done = vi.fn();
    const drain = Effect.runPromise(broker.drainRecordings()).then(done);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { host: { grantId: 'late' } }));
    expect(done).not.toHaveBeenCalled();
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { stoppedGrantId: 'late' }));
    await drain;
    expect(done).toHaveBeenCalledOnce();
    expect(broker.state()).toMatchObject({ phase: 'inactive', artifact: { status: 'failed' } });
    broker.close();
  });

  it('pins recording publication to one stop, even across reactivation', async () => {
    let finish!: (path: string) => void;
    const saved = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const publishRecording = vi.fn(() => saved);
    const broker = createComputerUseApi({ hubToken: 'hub', publishRecording });
    const stop = (input: unknown) => broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, input));
    const start = async (grantId: string, record: boolean) => {
      const { requestId } = activate(broker, {
        target: { scope: 'desktop' },
        access: record ? ['see', 'record'] : ['see'],
      });
      await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
      await stop({ host: { grantId } });
      return requestId!;
    };
    const artifact = { artifactId: 'movie', status: 'ready', sizeBytes: 4 };
    const requestId = await start('first', true);
    for (const stoppedGrantId of [undefined, 'other']) {
      expect((await stop({ stoppedGrantId, artifact })).status).toBe(409);
      expect(broker.state().phase).toBe('active');
    }
    expect(publishRecording).not.toHaveBeenCalled();
    await broker.sessionClient().stop();
    await stop({ stoppedGrantId: 'first', artifact });
    expect(broker.state().phase).toBe('inactive');
    expect(broker.state().artifact).toBeUndefined();
    expect(publishRecording).toHaveBeenCalledWith(requestId, artifact);
    const next = await start('second', false);
    expect((await stop({ stoppedGrantId: 'first', artifact })).status).toBe(409);
    finish('artifact:computer-use/movie.mp4');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(broker.state()).toMatchObject({ phase: 'active', requestId: next });
    expect(broker.state().artifact).toBeUndefined();
    await stop({ stoppedGrantId: 'second', artifact });
    expect(broker.state().artifact).toBeUndefined();
    expect(publishRecording).toHaveBeenCalledOnce();
    broker.close();
  });

  it('rejects a late health answer after stop without observing or disturbing the successor', async () => {
    const broker = createComputerUseApi({ hubToken: 'hub' });
    const post = (url: string, value: unknown) => broker.fetch(request(url, 'POST', hub, value));
    const start = async () => {
      const { requestId } = activate(broker, { target: { scope: 'desktop' }, access: ['see', 'record'] });
      await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
      await post(COMPUTER_USE_ROUTES.hubStop, { host: { grantId: 'same' } });
      return requestId!;
    };
    const original = await start();
    const check = expect(broker.recordingStatus(original)).rejects.toThrow();
    await vi.waitFor(() => expect(broker.state().controlPending).toBe(true));
    const control = (await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubControlNext, 'GET', hub))).json()) as {
      id: string;
    };
    expect(control).toMatchObject({ operation: 'lease_status', grantId: 'same' });
    await broker.sessionClient().stop();
    await post(COMPUTER_USE_ROUTES.hubStop, { stoppedGrantId: 'same' });
    await check;
    expect(broker.state().artifact?.status).toBe('failed');
    const next = await start();
    expect(next).not.toEqual(original);
    expect(
      (
        await post(COMPUTER_USE_ROUTES.hubControlComplete, {
          id: control.id,
          result: { grantId: 'same', ownedBySession: true, recording: 'active' },
        })
      ).status,
    ).toBe(409);
    await expect(broker.recordingStatus(original)).rejects.toThrow('changed');
    expect(broker.state()).toMatchObject({ phase: 'active', requestId: next });
    expect(await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubNext, 'GET', hub))).json()).toBeNull();
    broker.close();
  });

  it('sanitizes completed artifacts and closes pending agent requests', async () => {
    const broker = createComputerUseApi({
      internalToken: 'internal',
      hubToken: 'hub',
      publishRecording: async () => 'artifact:computer-use/movie.mp4',
    });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    activate(broker, { ...value, access: ['see', 'record'] });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'grant-1', expiresAt: Date.now() + 60_000 },
      }),
    );
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.agentStop, 'POST', internal))).status).toBe(202);
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        stoppedGrantId: 'grant-1',
        artifact: {
          sizeBytes: 4,
          artifactId: 'artifact-1',
          status: 'ready',
          downloadUrl: 'file:///private/recording.mov',
          previewUrl: '/api/plugins/computer-use/artifacts/artifact-1',
          actionCount: 2,
        },
      }),
    );
    expect(broker.state()).toMatchObject({
      phase: 'inactive',
      artifact: { artifactId: 'artifact-1', previewUrl: '/api/plugins/computer-use/artifacts/artifact-1' },
    });
    expect(JSON.stringify(broker.state())).not.toContain('file:///');

    expect((await broker.fetch(request('/unknown', 'GET', {}))).status).toBe(404);
    broker.close();
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.hubState, 'GET', hub))).status).toBe(503);
  });

  it('rejects stale hub completions and propagates one host error to the agent', async () => {
    const broker = createComputerUseApi({ internalToken: 'internal', hubToken: 'hub' });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    expect(await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub))).json()).toBeNull();
    expect(await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubAuthorization, 'GET', hub))).json()).toBeNull();
    activate(broker, value);
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { host: {} }))).status).toBe(502);
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'grant-1', expiresAt: Date.now() + 60_000 },
      }),
    );

    const action = broker.fetch(
      request(COMPUTER_USE_ROUTES.agentAction, 'POST', internal, {
        kind: 'press',
        snapshotId: 'snapshot-1',
        elementRef: 'button-1',
      }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pending = (await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubNext, 'GET', hub))).json()) as {
      id: string;
    };
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, { id: 'wrong' }))).status).toBe(
      409,
    );
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, { id: pending.id, error: 'failed' }));
    expect((await action).status).toBe(502);
  });

  it('keeps the session active after a recoverable typed hubComplete error and stops on a fatal one', async () => {
    for (const [code, phase] of [
      ['unsupported_action', 'active'],
      ['stale_request', 'active'],
      ['action_unconfirmed', 'active'],
      ['desktop_failure', 'active'],
      [undefined, 'active'],
      ['desktop_unavailable', 'stopping'],
    ] as const) {
      const f = await inputFixture();
      try {
        const action = f.act('plain');
        const pending = await f.next();
        const completed = await f.broker.fetch(
          request(COMPUTER_USE_ROUTES.hubComplete, 'POST', hub, {
            id: pending.id,
            error: 'host refused',
            ...(code === undefined ? {} : { code }),
          }),
        );
        expect(completed.status).toBe(200);
        expect((await action).status).toBe(502);
        expect(f.broker.state().phase).toBe(phase);
        expect(f.broker.state().failure?.message).toBe(phase === 'stopping' ? 'host refused' : undefined);
      } finally {
        f.broker.close();
      }
    }
  });

  it('settles an in-flight request when the agent stops and permits a later activation', async () => {
    const broker = createComputerUseApi({ internalToken: 'internal', hubToken: 'hub' });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    activate(broker, value);
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'grant-1', expiresAt: Date.now() + 60_000 },
      }),
    );

    const observation = broker.fetch(request(COMPUTER_USE_ROUTES.agentObserve, 'POST', internal, {}));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await broker.fetch(request(COMPUTER_USE_ROUTES.agentStop, 'POST', internal))).status).toBe(202);
    expect((await observation).status).toBe(502);
    expect(await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubNext, 'GET', hub))).json()).toBeNull();

    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { stoppedGrantId: 'grant-1' }));
    expect(activate(broker, value).phase).toBe('awaiting_confirmation');
  });

  it('keeps access when a request exceeds its deadline', async () => {
    const broker = createComputerUseApi({
      internalToken: 'internal',
      hubToken: 'hub',
      requestTimeoutMs: 5,
    });
    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    activate(broker, value);
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        host: { grantId: 'grant-1', expiresAt: Date.now() + 60_000 },
      }),
    );

    const response = await broker.fetch(request(COMPUTER_USE_ROUTES.agentObserve, 'POST', internal, {}));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'The computer-use request timed out.' });
    expect(broker.state().phase).toBe('active');
    expect(await (await broker.fetch(request(COMPUTER_USE_ROUTES.hubNext, 'GET', hub))).json()).toBeNull();
  });
  it('treats malformed JSON and invalid artifact metadata as untrusted input', async () => {
    const broker = createComputerUseApi({ hubToken: 'hub' });
    const malformed = new Request(`http://host${COMPUTER_USE_ROUTES.hubStop}`, {
      method: 'POST',
      headers: hub,
      body: '{',
    });
    // The broker reads malformed JSON as an empty body, so it cannot forge a grant, failure or artifact.
    expect((await broker.fetch(malformed)).status).toBe(200);
    expect(broker.state()).toMatchObject({ phase: 'inactive' });
    expect(broker.state().artifact).toBeUndefined();

    const value = { target: { windowId: 'w1', bundleId: 'app.fixture' } };
    activate(broker, value);
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { error: 'unavailable' }));
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { artifact: { artifactId: 'bad' } }));
    expect(broker.state().artifact).toBeUndefined();
    activate(broker, { ...value, access: ['see', 'record'] });
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubActivation, 'GET', hub));
    await broker.fetch(request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, { host: { grantId: 'record-grant' } }));
    await broker.fetch(
      request(COMPUTER_USE_ROUTES.hubStop, 'POST', hub, {
        stoppedGrantId: 'record-grant',
        artifact: {
          artifactId: 'failed-recording',
          status: 'failed',
          failure: { code: 'recording_failed', message: 'Screen recording did not complete.' },
        },
      }),
    );
    expect(broker.state().artifact?.failure).toEqual({
      code: 'recording_failed',
      message: 'Screen recording did not complete.',
    });
  });
});

describe('observationOptions', () => {
  it('keeps documented bounded options and refuses the rest', () => {
    const query = { root: 'dock', label: 'chat', role: 'AXButton', offset: 0, limit: 500, includeScreenshot: false };
    expect(observationOptions(query)).toEqual(query);
    for (const bad of [{ limit: 501 }, { offset: -1 }, { offset: 1.5 }, { label: '' }, { grantId: 'x' }])
      expect(() => observationOptions(bad)).toThrow(TypeError);
  });
});
