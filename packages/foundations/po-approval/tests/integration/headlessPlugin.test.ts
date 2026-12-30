import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  gateApproval,
  PO_APPROVAL_CONTRACT,
  type PoApprovalPolicy,
  type PoApprovalService,
  type PoApprovedCall,
} from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_SCOPED_PROVIDER, PO_DB_READINESS_CONTRACT, PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, References, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { APPROVAL_ROOT_SERVICE } from '../../src/services/approvalRoot/type';
import * as approvalStore from '../../src/services/approvalStore';
import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { approvalNamespace, database, migrateApproval } from '../support/database';

const describe_ = (requirement: 'ask' | 'human'): PoApprovalPolicy => ({
  requirement,
  describe: () => ({ title: 'Send', summary: 'to ann' }),
});

/** A served server host for one level; `registrations` overrides what the test records. */
function serverHost(
  level: 'host' | 'session',
  context: Record<string, unknown>,
  registrations: Partial<Record<'registerApi' | 'registerChannel' | 'registerMethod', unknown>> = {},
): PoServerHostService {
  const registration = () => ({ mounted: true, dispose() {} });
  return {
    scope: level,
    context: { scope: level, ...context },
    registerApi: registration,
    registerChannel: registration,
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
    ...registrations,
  } as unknown as PoServerHostService;
}

/** A global scope keeping the queue, and one session scope below it with the plugin applied. */
async function session(
  options: {
    agent?: boolean;
    root?: boolean;
    start?: boolean;
    codemode?: boolean;
    admission?: { admissionReady: boolean; onAdmissionReady(listener: () => void): () => void };
  } = {},
) {
  const global = await PoServerScope.open('host');
  const store = await createApprovalStore({ database: await database() });
  const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
  if (options.root !== false) await global.bind(APPROVAL_ROOT_SERVICE, root);
  let started = false;
  let capabilitiesReady = true;
  const admitMessage = vi.fn(async () => {
    if (!started) throw new Error('Headless capability preparation is not ready');
  });
  const apis: PoApi[] = [];
  const channels: PoHubChannel[] = [];
  const methods = new Map<string, (input: never) => Promise<unknown>>();
  const hooks: PoHeadlessHook[] = [];
  const selectionListeners = new Set<() => void>();
  const resources: PoHeadlessResource[] = [];
  const namespaces: PoCodemodeNamespace[] = [];
  const restrictions: { excludedTools?: readonly string[] }[] = [];
  const notify = vi.fn(async () => undefined);
  const execution = {
    sessionId: 'session-1',
    session: {
      get admissionReady() {
        return options.admission?.admissionReady;
      },
      onAdmissionReady:
        options.admission?.onAdmissionReady ??
        ((listener: () => void) => {
          const notify = () => {
            if (started && capabilitiesReady) listener();
          };
          selectionListeners.add(notify);
          notify();
          return () => selectionListeners.delete(notify);
        }),
      admitMessage,
      get started() {
        return started;
      },
    },
    client: { notify },
  };
  const applySelection = () => {
    capabilitiesReady = true;
    for (const listener of selectionListeners) listener();
  };
  const dispatch = async (event: 'session_start' | 'session_ready') => {
    if (event === 'session_ready') {
      started = true;
      for (const listener of selectionListeners) listener();
    }
    for (const hook of hooks) if (hook.event === event) await hook.handle({}, execution as never);
  };
  const scope = await PoServerScope.open('session', global);
  await scope.serve({
    host: serverHost(
      'session',
      { sessionId: 'session-1', onNotice: () => undefined },
      {
        registerApi(api: PoApi) {
          apis.push(api);
          return { mounted: true, dispose() {} };
        },
        registerChannel(channel: PoHubChannel) {
          channels.push(channel);
          return { mounted: true, dispose() {} };
        },
        registerMethod: (
          definition: { method: string },
          handler: (input: never, caller: object) => Promise<unknown>,
        ) => {
          methods.set(definition.method, (input) => handler(input, {}));
          return { mounted: true, dispose() {} };
        },
      },
    ),
    platform: createNodePlatform(),
  });
  if (options.codemode === true)
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register: (_owner: string, namespace: PoCodemodeNamespace) => {
        namespaces.push(namespace);
        return { dispose: () => void namespaces.splice(namespaces.indexOf(namespace), 1) };
      },
    } as unknown as PoCodemodeService);
  if (options.agent !== false)
    await scope.bind(PoHeadlessHost, {
      context: execution,
      assertActive: vi.fn(),
      inspectCapabilities: () => ({ ready: capabilitiesReady, revision: 1, capabilities: [] }),
      subscribeSelection: (listener: () => void) => {
        selectionListeners.add(listener);
        return () => selectionListeners.delete(listener);
      },
      registerTool: () => ({ dispose() {} }),
      // Session APIs mount as activities; this host runs them at once.
      registerActivity: (activity: { start: () => (() => void) | void }) => {
        const stop = activity.start();
        return { dispose: () => stop?.() };
      },
      registerToolRestriction: (restriction: { excludedTools?: readonly string[] }) => {
        restrictions.push(restriction);
        return { dispose: () => void restrictions.splice(restrictions.indexOf(restriction), 1) };
      },
      registerResource: (resource: PoHeadlessResource) => {
        resources.push(resource);
        return { dispose() {} };
      },
      registerHook: (hook: PoHeadlessHook) => {
        hooks.push(hook);
        return {
          dispose: () => {
            hooks.splice(hooks.indexOf(hook), 1);
          },
        };
      },
    } as unknown as PoHeadlessHostService);
  await scope.install([serverPlugin]);
  if (options.start !== false) {
    await dispatch('session_start');
    await dispatch('session_ready');
  }
  return {
    global,
    root,
    admitMessage,
    notify,
    dispatch,
    applySelection,
    async reload() {
      capabilitiesReady = false;
      await scope.uninstall([serverPlugin.name]);
      await scope.install([serverPlugin]);
    },
    service: () => scope.resolve(PO_APPROVAL_CONTRACT),
    apis,
    channels,
    methods,
    resources,
    namespaces,
    restrictions,
    execution,
    async dispose() {
      await scope.dispose();
      root.dispose();
      await store.close();
      await global.dispose();
    },
  };
}

const gate = (
  service: PoApprovalService | undefined,
  requirement: 'ask' | 'human' = 'human',
  interaction: 'interactive' | 'unattended' = 'interactive',
) =>
  gateApproval({
    policy: describe_(requirement),
    operation: { kind: 'tool', name: 'send' },
    input: { to: 'ann' },
    arguments: { to: 'ann' },
    sessionId: 'session-1',
    toolCallId: 'call-1',
    service,
    interaction,
    caller: 'main',
  });

describe('po-approval server plugin', () => {
  it('offers the approval namespace and withdraws approval_withdraw only while code mode is bound', async () => {
    const plain = await session();
    expect(plain.namespaces).toEqual([]);
    expect(plain.restrictions).toEqual([]);
    await plain.dispose();
    const opened = await session({ codemode: true });
    expect(opened.namespaces.map(({ name }) => name)).toEqual(['approval']);
    expect(opened.restrictions).toEqual([{ excludedTools: ['approval_withdraw', 'approval_escalate'] }]);
    const guide = opened.resources.find(({ name }) => name === 'codemode-how-to-approval');
    expect(guide).toMatchObject({ kind: 'skill', pinned: true });
    expect(guide?.when).toBeUndefined();
    expect(await guide?.read(opened.execution as never)).toContain('approval.attachEvidence');
    const { namespaces, restrictions } = opened;
    await opened.dispose();
    expect(namespaces).toEqual([]);
    expect(restrictions).toEqual([]);
  });

  it('registers a readable approval authoring skill only for Help mode', async () => {
    const opened = await session();
    try {
      const skill = opened.resources.find(({ name }) => name === 'help-how-to-approval');
      expect(skill).toMatchObject({ kind: 'skill', when: PO_HELP_WHEN });
      expect(await skill?.read(opened.execution as never)).toContain('Denial feedback');
    } finally {
      await opened.dispose();
    }
  });

  it('waits for admission and resumes an owed outcome without executing again', async () => {
    const listeners = new Set<() => void>();
    const admission = {
      admissionReady: false,
      onAdmissionReady(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const opened = await session({ admission });
    const run = vi.fn(async () => {
      admission.admissionReady = false;
      return { ok: true };
    });
    opened.service()!.registerExecutor('tool', run);
    await gate(opened.service());
    const [record] = await opened.root.open('session-1');
    await opened.root.decide(record!.id, record!.revision, 'approve');
    opened.applySelection();
    await opened.root.drain('session-1');
    expect(run).not.toHaveBeenCalled();
    admission.admissionReady = true;
    listeners.forEach((ready) => ready());
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await opened.root.drain('session-1');
    expect(opened.admitMessage).not.toHaveBeenCalled();
    admission.admissionReady = true;
    listeners.forEach((ready) => ready());
    await vi.waitFor(() => expect(opened.admitMessage).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledOnce();
    await opened.dispose();
    expect(listeners.size).toBe(0);
  });

  it('waits for session_ready to replay and deliver saved work exactly once', async () => {
    const opened = await session({ start: false });
    const run = vi.fn(async () => ({ ok: true }));
    opened.service()!.registerExecutor('tool', run);
    await gate(opened.service());
    const [record] = await opened.root.open('session-1');
    await opened.root.decide(record!.id, record!.revision, 'approve');
    opened.applySelection();
    await opened.root.drain('session-1');
    expect(run).not.toHaveBeenCalled();
    expect(opened.admitMessage).not.toHaveBeenCalled();
    expect((await opened.root.open('session-1'))[0]?.state).toBe('approved');
    await opened.dispatch('session_start');
    await opened.root.drain('session-1');
    expect(run).not.toHaveBeenCalled();
    expect(opened.admitMessage).not.toHaveBeenCalled();
    await opened.dispatch('session_ready');
    await opened.root.drain('session-1');
    await opened.dispatch('session_ready');
    await opened.root.drain('session-1');
    expect(run).toHaveBeenCalledOnce();
    expect(opened.admitMessage).toHaveBeenCalledOnce();
    expect(await opened.root.unsettled('session-1')).toEqual([]);
    await opened.dispose();
  });

  it('replays and delivers an already approved call after packages reload without another startup hook', async () => {
    const opened = await session();
    const run = vi.fn(async () => ({ ok: true }));
    try {
      await gate(opened.service());
      const [record] = await opened.root.open('session-1');
      await opened.reload();
      opened.service()!.registerExecutor('tool', run);
      await opened.root.decide(record!.id, record!.revision, 'approve');
      await opened.root.drain('session-1');
      expect(run).not.toHaveBeenCalled();
      opened.applySelection();
      await opened.root.drain('session-1');
      expect(run).toHaveBeenCalledOnce();
      expect(opened.admitMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'approval-outcome', details: { approvalId: record!.id, state: 'succeeded' } }),
        'steer',
        `approval:${record!.id}:succeeded`,
      );
      expect(await opened.root.unsettled('session-1')).toEqual([]);
    } finally {
      await opened.dispose();
    }
  });
  it('tells the person through the session client when a call starts waiting', async () => {
    const opened = await session();
    await gate(opened.service());
    await vi.waitFor(() => expect(opened.notify).toHaveBeenCalledOnce());
    expect(opened.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Approval needed', attention: true }));
    await opened.dispose();
  });

  it.each(['interactive', 'unattended'] as const)(
    'returns a pending receipt and replays once in its source session (%s)',
    async (interaction) => {
      const opened = await session();
      const run = vi.fn(async () => ({ content: [{ type: 'text', text: 'sent' }] }));
      opened.service()!.registerExecutor('tool', run);
      const result = await gate(opened.service(), 'human', interaction);
      expect(result).toMatchObject({ ok: false, pending: true });
      expect(run).not.toHaveBeenCalled();
      const [record] = await opened.root.open('session-1');
      await opened.root.decide(record!.id, record!.revision, 'approve');
      await opened.root.drain('session-1');
      await opened.root.drain('session-1');
      expect(await opened.root.open('other-session')).toEqual([]);
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]).toEqual([
        { approvalId: record!.id, operation: { kind: 'tool', name: 'send' }, input: { to: 'ann' } },
        expect.any(AbortSignal),
      ]);
      expect(opened.admitMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'approval-outcome', text: expect.stringContaining('sent') }),
        'steer',
        `approval:${record!.id}:succeeded`,
      );
      await opened.dispose();
    },
  );

  it('publishes unattended main requests to their source Activity card without arguments', async () => {
    const opened = await session();
    const publish = vi.fn();
    const source = opened.channels[0]!.start({ publish, onNotice: () => undefined } as never);
    source.sessionAdded?.({ sessionId: 'session-1', cwd: '/repo' });
    await gate(opened.service(), 'human', 'unattended');
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith('session-1', {
        approvals: [expect.objectContaining({ title: 'Send', state: 'pending' })],
      }),
    );
    expect(JSON.stringify(publish.mock.calls)).not.toContain('"to":"ann"');
    expect(source.payloadFor({ sessionId: 'session-1', cwd: '/repo' })).toMatchObject({
      approvals: [{ title: 'Send' }],
    });
    source.close();
    await opened.dispose();
  });

  it.each(['interactive', 'unattended'] as const)('never runs a denied call (%s)', async (interaction) => {
    const opened = await session();
    const run = vi.fn(async () => undefined);
    opened.service()!.registerExecutor('tool', run);
    await gate(opened.service(), 'human', interaction);
    const [record] = await opened.root.open('session-1');
    await opened.root.decide(record!.id, record!.revision, 'deny');
    await opened.root.drain('session-1');
    expect(run).not.toHaveBeenCalled();
    await opened.dispose();
  });

  it('returns feedback to the requesting session without running a call denied through its decide method', async () => {
    const opened = await session();
    const run = vi.fn(async () => undefined);
    opened.service()!.registerExecutor('tool', run);
    await gate(opened.service(), 'human', 'interactive');
    const [record] = await opened.root.open('session-1');
    const decide = opened.methods.get('decide')!;
    expect(
      await decide({ id: record!.id, revision: record!.revision, decision: 'approve', feedback: 'no' } as never),
    ).toMatchObject({ ok: false, message: expect.stringContaining('only come with a denial') });
    expect(
      await decide({ id: record!.id, revision: record!.revision, decision: 'deny', feedback: ' Shorter ' } as never),
    ).toEqual({ ok: true });
    await opened.root.drain('session-1');
    expect(run).not.toHaveBeenCalled();
    expect(opened.admitMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: 'approval-outcome',
        text: expect.stringContaining("The person's feedback:\nShorter"),
      }),
      'steer',
      `approval:${record!.id}:denied`,
    );
    expect(await opened.root.open('session-1')).toEqual([]);
    await opened.dispose();
  });

  it('holds automatic resume while a yielded call is owed and delivers its outcome as a follow-up turn', async () => {
    const opened = await session();
    try {
      const service = opened.service()!;
      const result = await gateApproval({
        policy: { ...describe_('human'), waitForDecision: true },
        operation: { kind: 'tool', name: 'send' },
        input: { to: 'ann' },
        arguments: { to: 'ann' },
        sessionId: 'session-1',
        toolCallId: 'call-1',
        service,
        caller: 'main',
      });
      expect(result).toMatchObject({ pending: true, waitForDecision: true });
      expect(await service.blocksAutomaticResume?.()).toBe(true);
      const [record] = await opened.root.open('session-1');
      await opened.root.decide(record!.id, record!.revision, 'deny', 'Shorter');
      await opened.root.drain('session-1');
      expect(opened.admitMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'approval-outcome', text: expect.stringContaining('Shorter') }),
        'followUp',
        `approval:${record!.id}:denied`,
      );
      expect(await service.blocksAutomaticResume?.()).toBe(false);
    } finally {
      await opened.dispose();
    }
  });

  it('binds nothing without an agent session or a global queue, so a human call is refused', async () => {
    for (const options of [{ agent: false }, { root: false }]) {
      const opened = await session(options);
      expect(opened.service()).toBeUndefined();
      expect(await gate(opened.service())).toMatchObject({ ok: false });
      expect(await opened.root.open()).toEqual([]);
      await opened.dispose();
    }
  });

  const voiceOwner = {
    voiceAuthority: { actor: { kind: 'host' as const }, recheck: (id: string) => id === 'session-1' },
  };

  it('keeps Voice approval route read-empty and refuses Voice decisions while keeping pending visible for the app', async () => {
    const opened = await session();
    try {
      const handler = opened.apis[0]!.start({} as PoApiContext);
      const url = 'http://approval.local/current';
      const current = () => handler.fetch(new Request(url), undefined, voiceOwner);

      await gate(opened.service(), 'human');
      expect(await (await current()).json()).toBeNull();
      const [human] = await opened.root.open('session-1');
      await opened.root.decide(human!.id, human!.revision, 'deny');

      const cases = [
        { operation: { kind: 'tool' as const, name: 'send' }, requirement: 'ask' as const },
        { operation: { kind: 'codemode' as const, name: 'run' }, requirement: 'ask' as const },
        { operation: { kind: 'grant' as const, name: 'browser.click' }, requirement: 'ask' as const },
        { operation: { kind: 'escalation' as const, name: 'escalate' }, requirement: 'human' as const },
      ];
      for (const [index, entry] of cases.entries()) {
        const { id } = await opened.service()!.submit({
          sessionId: 'session-1',
          toolCallId: `voice-route-${index}`,
          operation: entry.operation,
          requirement: entry.requirement,
          description: { title: 'Send?', summary: 'to ann' },
          input: null,
        });
        expect((await current()).status).toBe(200);
        expect(await (await current()).json()).toBeNull();

        for (const decision of ['approved', 'denied'] as const) {
          const response = await handler.fetch(
            new Request(url, {
              method: 'POST',
              body: JSON.stringify({ approvalId: id, revision: 1, decision, channel: 'voice' }),
            }),
            undefined,
            voiceOwner,
          );
          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({ answered: false });
        }
        expect(await opened.root.open('session-1')).toMatchObject([{ id, revision: 1, state: 'pending' }]);
        await opened.root.decide(id, 1, 'deny', undefined, { hostOwner: true, channel: 'web' });
        expect(await opened.root.open('session-1')).toEqual([]);
      }

      const { id } = await opened.service()!.submit({
        sessionId: 'session-1',
        toolCallId: 'owner-only',
        operation: { kind: 'tool', name: 'send' },
        requirement: 'ask',
        description: { title: 'Send?', summary: '', ownerOnly: true },
        input: null,
      });
      // Malformed / invalid schema bodies are still rejected with 400
      for (const body of [
        null,
        {},
        { approvalId: id, decision: 'approved', channel: 'voice' },
        { approvalId: id, revision: 1, decision: 'approved', channel: 'app' },
      ]) {
        const response = await handler.fetch(
          new Request(url, { method: 'POST', body: JSON.stringify(body) }),
          undefined,
          voiceOwner,
        );
        expect(response.status).toBe(400);
      }
      const malformed = await handler.fetch(new Request(url, { method: 'POST', body: '{' }), undefined, voiceOwner);
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toEqual({ error: 'Invalid approval answer' });
      expect(
        (await handler.fetch(new Request('http://approval.local/not-current'), undefined, voiceOwner)).status,
      ).toBe(404);
      expect((await handler.fetch(new Request(url, { method: 'DELETE' }), undefined, voiceOwner)).status).toBe(405);

      // Unverified or forged Voice actors remain 403
      const vote = JSON.stringify({ approvalId: id, revision: 1, decision: 'denied', channel: 'voice' });
      for (const header of [undefined, 'unverified', '{"kind":"host"}']) {
        const headers = header === undefined ? undefined : { 'x-po-voice-actor': header };
        expect((await handler.fetch(new Request(url, { headers }))).status).toBe(403);
        expect((await handler.fetch(new Request(url, { headers, method: 'POST', body: vote }))).status).toBe(403);
      }
      const member = {
        voiceAuthority: {
          actor: { kind: 'member' as const, issuer: 'team', subject: 'ada', orgIncarnation: 3 },
          recheck: () => true,
        },
      };
      expect(await (await handler.fetch(new Request(url), undefined, member)).json()).toBeNull();
      const memberVote = await handler.fetch(new Request(url, { method: 'POST', body: vote }), undefined, member);
      expect(memberVote.status).toBe(403);
      expect(await memberVote.json()).toEqual({ answered: false });
      expect(await opened.root.open('session-1')).toMatchObject([{ id, revision: 1, state: 'pending' }]);
    } finally {
      await opened.dispose();
    }
  });

  it('answers only its own requests and refuses dismissal while the session is attached', async () => {
    const opened = await session();
    const decide = opened.methods.get('decide')!;
    const dismiss = opened.methods.get('dismiss')!;
    const run = vi.fn(async () => undefined);
    const stop = opened.service()!.registerExecutor('codemode', run);
    stop();
    await gate(opened.service());
    const [record] = await opened.root.open('session-1');
    expect(await decide({ id: 'other', revision: 1, decision: 'approve' } as never)).toMatchObject({
      ok: false,
      message: 'This approval is no longer here.',
    });
    expect(await dismiss({ id: 'other' } as never)).toMatchObject({ ok: false });
    expect(await decide({ id: record!.id, revision: record!.revision, decision: 'approve' } as never)).toEqual({
      ok: true,
    });
    expect(await dismiss({ id: record!.id } as never)).toMatchObject({
      ok: false,
      message: expect.stringContaining('session is gone'),
    });
    expect(run).not.toHaveBeenCalled();
    expect(await opened.root.open('session-1')).toMatchObject([{ id: record!.id, state: 'approved' }]);
    await opened.dispose();
  });

  it('stops publishing a removed session and never decides pending approvals via Voice', async () => {
    const opened = await session();
    const publish = vi.fn();
    const source = opened.channels[0]!.start({ publish, onNotice: () => undefined } as never);
    source.sessionAdded?.({ sessionId: 'session-1', cwd: '/repo' });
    source.sessionRemoved?.('session-1');
    await gate(opened.service(), 'ask');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(publish).not.toHaveBeenCalledWith('session-1', expect.objectContaining({ approvals: [expect.anything()] }));
    source.close();
    const handler = opened.apis[0]!.start({} as PoApiContext);
    expect(
      await (await handler.fetch(new Request('http://approval.local/current'), undefined, voiceOwner)).json(),
    ).toBeNull();
    const [record] = await opened.root.open('session-1');
    const decideSpy = vi.spyOn(opened.root, 'decide');
    const response = await handler.fetch(
      new Request('http://approval.local/current', {
        method: 'POST',
        body: JSON.stringify({
          approvalId: record!.id,
          revision: record!.revision,
          decision: 'approved',
          channel: 'voice',
        }),
      }),
      undefined,
      voiceOwner,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ answered: false });
    expect(decideSpy).not.toHaveBeenCalled();
    await opened.dispose();
  });

  it('unbinds with the session scope', async () => {
    const opened = await session();
    const service = opened.service;
    await opened.dispose();
    expect(service()).toBeUndefined();
  });

  it('keeps human calls refused when the global queue is absent and attaches automatically when it arrives later', async () => {
    const opened = await session({ root: false });
    try {
      expect(opened.service()).toBeUndefined();
      expect(await gate(opened.service())).toMatchObject({ ok: false });

      await opened.global.bind(APPROVAL_ROOT_SERVICE, opened.root);
      await vi.waitFor(() => expect(opened.service()).toBeDefined());

      const run = vi.fn(async () => ({ ok: true }));
      opened.service()!.registerExecutor('tool', run);
      await gate(opened.service());
      const [record] = await opened.root.open('session-1');
      await opened.root.decide(record!.id, record!.revision, 'approve');
      await opened.root.drain('session-1');

      expect(run).toHaveBeenCalledOnce();
      expect(opened.admitMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'approval-outcome', details: { approvalId: record!.id, state: 'succeeded' } }),
        'steer',
        `approval:${record!.id}:succeeded`,
      );
      expect(await opened.root.unsettled('session-1')).toEqual([]);
    } finally {
      await opened.dispose();
    }
  });
});

/** A distinct plugin object with the same roots and surfaces, modeling a rebuilt package on hot reload. */
function distinctApprovalBuild(): typeof serverPlugin {
  return { ...serverPlugin };
}

async function hostAndSession(
  options: {
    run?: (call: PoApprovedCall, signal: AbortSignal) => Promise<unknown>;
    telemetry?: NonNullable<Parameters<PoServerScope['serve']>[0]['platform']['telemetry']>;
  } = {},
) {
  const homeDirectory = await mkdtemp(path.join(tmpdir(), 'po-approval-reload-'));
  const sqliteEvents: string[] = [];
  let openCount = 0;
  let activeOpens = 0;
  let maxConcurrentOpens = 0;
  // Each queue generation opens one store over the shared po/db; opens and closes are counted.
  const realCreateStore = approvalStore.createApprovalStore;
  const open = vi.spyOn(approvalStore, 'createApprovalStore').mockImplementation(async (storeOptions) => {
    const index = ++openCount;
    activeOpens += 1;
    maxConcurrentOpens = Math.max(maxConcurrentOpens, activeOpens);
    sqliteEvents.push(`open:${index}`);
    const store = await realCreateStore(storeOptions);
    const originalClose = store.close.bind(store);
    return Object.assign(store, {
      async close() {
        await originalClose();
        activeOpens -= 1;
        sqliteEvents.push(`close:${index}`);
      },
    });
  });
  const poDb = await createTestPoDb(path.join(homeDirectory, 'po.sqlite'));

  const hostMethods = new Map<string, (input: never, caller?: object) => Promise<unknown>>();
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_DB_READINESS_CONTRACT, await migrateApproval(poDb));
  await hostScope.bind(PO_DB_SCOPED_PROVIDER, async () => approvalNamespace(poDb));
  await hostScope.bind(PO_DB_STATUS_CONTRACT, { status: 'ready' } as never);
  await hostScope.serve({
    host: serverHost(
      'host',
      {
        homeDirectory,
        environment: {},
        onNotice: () => undefined,
        sessionService: {
          isLive: (id: string) => id === 'session-1',
          scopes: () => [{ sessionId: 'session-1', cwd: '/repo' }],
          dormant: () => [],
        },
      },
      {
        registerMethod: (
          definition: { method: string },
          handler: (input: never, caller: object) => Promise<unknown>,
        ) => {
          hostMethods.set(definition.method, (input, caller = { isHostOwner: true }) => handler(input, caller));
          return {
            mounted: true,
            dispose() {
              hostMethods.delete(definition.method);
            },
          };
        },
      },
    ),
    // Real file system under the temporary home.
    platform: { ...createNodePlatform(), telemetry: options.telemetry },
  });

  let started = false;
  const admitMessage = vi.fn(async () => {
    if (!started) throw new Error('Headless capability preparation is not ready');
  });
  const notify = vi.fn(async () => undefined);
  const channels: PoHubChannel[] = [];
  const hooks: PoHeadlessHook[] = [];
  const selectionListeners = new Set<() => void>();
  const execution = {
    sessionId: 'session-1',
    session: {
      admitMessage,
      onAdmissionReady(listener: () => void) {
        selectionListeners.add(listener);
        if (started) listener();
        return () => selectionListeners.delete(listener);
      },
      get started() {
        return started;
      },
    },
    client: { notify },
  };
  const dispatch = async (event: 'session_start' | 'session_ready') => {
    if (event === 'session_ready') {
      started = true;
      for (const listener of selectionListeners) listener();
    }
    for (const hook of hooks) if (hook.event === event) await hook.handle({}, execution as never);
  };

  const sessionScope = await PoServerScope.open('session', hostScope);
  await sessionScope.serve({
    host: serverHost(
      'session',
      { sessionId: 'session-1', onNotice: () => undefined },
      {
        registerChannel(channel: PoHubChannel) {
          channels.push(channel);
          return { mounted: true, dispose() {} };
        },
      },
    ),
    platform: createNodePlatform(),
  });
  await sessionScope.bind(PoHeadlessHost, {
    context: execution,
    assertActive: vi.fn(),
    inspectCapabilities: () => ({ ready: true, revision: 1, capabilities: [] }),
    subscribeSelection: (listener: () => void) => {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
    registerTool: () => ({ dispose() {} }),
    registerActivity: () => ({ dispose() {} }),
    registerToolRestriction: () => ({ dispose() {} }),
    registerResource: () => ({ dispose() {} }),
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return {
        dispose: () => {
          const index = hooks.indexOf(hook);
          if (index >= 0) hooks.splice(index, 1);
        },
      };
    },
  } as unknown as PoHeadlessHostService);

  const run = vi.fn(options.run ?? (async () => ({ content: [{ type: 'text', text: 'applied' }] })));
  // Models headlessHost/po-codemode reactively registering executors whenever PO_APPROVAL_CONTRACT binds.
  const stopExecutor = sessionScope.follow(PO_APPROVAL_CONTRACT, (approval) => approval.registerExecutor('tool', run));

  const build1 = distinctApprovalBuild();
  await hostScope.install([build1]);
  await sessionScope.install([build1]);
  await dispatch('session_start');
  await dispatch('session_ready');

  return {
    hostScope,
    sessionScope,
    hostMethods,
    channels,
    admitMessage,
    run,
    open,
    sqliteEvents,
    get maxConcurrentOpens() {
      return maxConcurrentOpens;
    },
    service: () => sessionScope.resolve(PO_APPROVAL_CONTRACT),
    hostRoot: () => hostScope.resolve(APPROVAL_ROOT_SERVICE),
    async dispose() {
      stopExecutor();
      await sessionScope.dispose();
      await hostScope.dispose();
      open.mockRestore();
      await poDb.close();
      await rm(homeDirectory, { recursive: true, force: true });
    },
  };
}

describe('po-approval host reload and channel recovery', () => {
  it('reports a pending decision through the borrowed host logger without approval details', async () => {
    const logs = vi.fn();
    const flush = vi.fn(async () => undefined);
    const env = await hostAndSession({
      telemetry: {
        minimumLogLevel: 'debug',
        logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
        tracer: Tracer.nativeTracer,
        endpointSource: 'none',
        flush,
      },
    });
    try {
      await expect(gate(env.service())).resolves.toMatchObject({ ok: false, pending: true });
      const [card] = await env.hostRoot()!.open('session-1');
      expect(card?.state).toBe('pending');
      await vi.waitFor(() =>
        expect(logs).toHaveBeenCalledExactlyOnceWith(['po_approval.submitted'], {
          'service.name': 'po-approval',
          kind: 'required',
          operationKind: 'tool',
          requirement: 'human',
          hasContentDigest: true,
        }),
      );
    } finally {
      await env.dispose();
    }
    expect(flush).not.toHaveBeenCalled();
  });
  it('rebinds a live session to a rebuilt host queue over one sqlite file without session_ready or selection events', async () => {
    const env = await hostAndSession();
    try {
      await gate(env.service());
      const [initial] = await env.hostRoot()!.open('session-1');
      expect(initial?.state).toBe('pending');

      const build2 = distinctApprovalBuild();
      await env.hostScope.install([build2]);

      expect(env.sqliteEvents).toEqual(['open:1', 'close:1', 'open:2']);
      expect(env.maxConcurrentOpens).toBe(1);

      // Decide on host v2 immediately without firing session_ready or applySelection.
      const decide = env.hostMethods.get('decide')!;
      expect(await decide({ id: initial!.id, revision: initial!.revision, decision: 'approve' } as never)).toEqual({
        ok: true,
      });

      await vi.waitFor(() => expect(env.run).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(env.admitMessage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: 'approval-outcome',
            details: { approvalId: initial!.id, state: 'succeeded' },
          }),
          'steer',
          `approval:${initial!.id}:succeeded`,
        ),
      );
      expect(await env.hostRoot()!.unsettled('session-1')).toEqual([]);

      // Also verify a decision arriving while the session is transiently unbound drains once rebound.
      await gate(env.service());
      const [second] = await env.hostRoot()!.open('session-1');
      const build3 = distinctApprovalBuild();
      await env.hostScope.install([build3]);
      await env.hostRoot()!.decide(second!.id, second!.revision, 'approve');
      await vi.waitFor(() => expect(env.run).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(env.admitMessage).toHaveBeenCalledTimes(2));
      expect(await env.hostRoot()!.unsettled('session-1')).toEqual([]);
    } finally {
      await env.dispose();
    }
  });

  it('mounts a different session build without opening a second sqlite store or failing on host-scope provide', async () => {
    const env = await hostAndSession();
    try {
      expect(env.open).toHaveBeenCalledTimes(1);
      const sessionBuild2 = distinctApprovalBuild();
      await env.sessionScope.install([sessionBuild2]);
      expect(env.open).toHaveBeenCalledTimes(1);
      expect(env.maxConcurrentOpens).toBe(1);

      await gate(env.service());
      const [record] = await env.hostRoot()!.open('session-1');
      await env.hostRoot()!.decide(record!.id, record!.revision, 'approve');
      await vi.waitFor(() => expect(env.run).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(env.admitMessage).toHaveBeenCalledOnce());
      expect(await env.hostRoot()!.unsettled('session-1')).toEqual([]);
    } finally {
      await env.dispose();
    }
  });

  it('quiesces an in-flight running call before opening v2 sqlite, avoiding duplicate execution or false success', async () => {
    let markStarted!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let abortedSeen = false;
    const env = await hostAndSession({
      run: (_call, signal) =>
        new Promise((_resolve, reject) => {
          markStarted();
          signal.addEventListener(
            'abort',
            () => {
              abortedSeen = true;
              // Settle asynchronously to prove host v1 quiesces before closing sqlite and opening v2.
              setTimeout(() => reject(new Error('session aborted during host reload')), 15);
            },
            { once: true },
          );
        }),
    });
    try {
      await gate(env.service());
      const [record] = await env.hostRoot()!.open('session-1');
      await env.hostRoot()!.decide(record!.id, record!.revision, 'approve');
      await runStarted;

      const build2 = distinctApprovalBuild();
      await env.hostScope.install([build2]);

      expect(abortedSeen).toBe(true);
      expect(env.sqliteEvents).toEqual(['open:1', 'close:1', 'open:2']);
      expect(env.maxConcurrentOpens).toBe(1);
      expect(env.run).toHaveBeenCalledOnce();

      await vi.waitFor(() =>
        expect(env.admitMessage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: 'approval-outcome',
            details: { approvalId: record!.id, state: 'interrupted' },
          }),
          'steer',
          `approval:${record!.id}:interrupted`,
        ),
      );
      expect(await env.hostRoot()!.unsettled('session-1')).toEqual([]);
    } finally {
      await env.dispose();
    }
  }, 15_000); // Allow the five-second lease drain before retirement aborts the executor.

  it('keeps channel reconnect payloads accurate across host reload even when an earlier cards read finishes late', async () => {
    const env = await hostAndSession();
    const publish = vi.fn();
    const directPublish = vi.fn();
    const source = env.channels[0]!.start({
      publish,
      onNotice: () => undefined,
      directEvents: { publish: directPublish },
    } as never);
    try {
      source.sessionAdded?.({ sessionId: 'session-1', cwd: '/repo' });
      await gate(env.service());
      await gate(env.service());
      const [first, second] = await env.hostRoot()!.open('session-1');
      expect(first).toBeDefined();
      expect(second).toBeDefined();

      await vi.waitFor(() => {
        const payload = source.payloadFor({ sessionId: 'session-1', cwd: '/repo' }) as
          | { approvals: { id: string }[] }
          | undefined;
        expect(payload?.approvals.map((card) => card.id)).toEqual([first!.id, second!.id]);
      });

      // Hold an in-flight v1 cards() read across the host swap and decision on v2.
      const v1Root = env.hostRoot()!;
      const realOpen = v1Root.open.bind(v1Root);
      const staleSnapshot = await realOpen('session-1');
      let releaseStaleRead!: () => void;
      let staleReadStarted!: () => void;
      const staleReadBegan = new Promise<void>((resolve) => {
        staleReadStarted = resolve;
      });
      vi.spyOn(v1Root, 'open').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            staleReadStarted();
            releaseStaleRead = () => resolve(staleSnapshot);
          }),
      );

      // Trigger a refresh on v1 that parks inside open() before the host swaps.
      await v1Root.attachEvidence('session-1', { id: second!.id, note: 'extra detail' });
      await staleReadBegan;

      // While a refresh is in flight, reconnect must not replay the stale cached actionable card.
      expect(
        source.payloadFor({ sessionId: 'session-1', cwd: '/repo' }, { isHostOwner: true } as never),
      ).toBeUndefined();

      // Swap host to v2 and approve the first card on v2 while the stale v1 read is still parked.
      const build2 = distinctApprovalBuild();
      await env.hostScope.install([build2]);
      await env.hostRoot()!.decide(first!.id, first!.revision, 'approve');
      await vi.waitFor(() => expect(env.run).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(env.admitMessage).toHaveBeenCalledOnce());

      // Release the stale v1 read containing both cards as pending; the monotonic refresh fence must drop it.
      releaseStaleRead();
      await new Promise((resolve) => setTimeout(resolve, 20));

      // The exclusive host cutover retired the structural session lease and its channel.
      const session = { sessionId: 'session-1', cwd: '/repo' };
      const caller = { isHostOwner: true } as never;
      expect(() => source.payloadFor(session, caller)).toThrow('reloading');
      const successor = env.channels
        .at(-1)!
        .start({ publish, onNotice: () => undefined, directEvents: { publish: directPublish } } as never);
      try {
        successor.sessionAdded?.(session);
        await vi.waitFor(() => {
          const reconnected = successor.payloadFor(session, caller) as
            | { approvals: { id: string; state: string; canDecide: boolean }[] }
            | undefined;
          expect(reconnected?.approvals.map((card) => card.id)).toEqual([second!.id]);
          expect(reconnected?.approvals[0]).toMatchObject({ id: second!.id, state: 'pending', canDecide: true });
        });
      } finally {
        successor.close();
      }
    } finally {
      source.close();
      await env.dispose();
    }
  });
});
