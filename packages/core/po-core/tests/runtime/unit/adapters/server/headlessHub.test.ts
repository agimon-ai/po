import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  COORDINATOR_SESSION_PROVENANCE,
  PO_SESSION_ATTENTION_EVENT,
  PO_SESSION_GROUPS_EVENT,
  PO_SESSION_NOTIFICATION_EVENT,
  type PoSessionAttention,
  type PoSessionGroups,
} from '../../../../../src/exports/hubChannel';
import type { PoHubChannel, PoHubSessionExecutionState } from '../../../../../src/exports/hubChannel';
import {
  createPoServerHost,
  defineServiceContract,
  PO_SESSION_LIFECYCLE_CONTRACT,
  PoServerScope,
  type LoadedServerPackage,
  type PoServiceContract,
} from '../../../../../src/exports/serverPlugin';
import { defineRoot, defineRoute } from '../../../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin, type PoEffectServerPlugin } from '../../../../../src/extensions/effectServerPlugin';
import { createPoNotificationEntryData, isPoNotificationEntryData } from '../../../../../src/schemas/notification';
import type { PoApi, PoApiContext } from '../../../../../src/schemas/packageApi';
import { profileOwnerKey } from '../../../../../src/schemas/profileIdentity';
import { bindGenerationContext, makeGenerationGate } from '../../../../../src/server/generationGate';
import { createHeadlessHub } from '../../../../../src/server/headlessHub';
import { scopeOf } from '../../../../../src/server/headlessHubHelpers';
import { sessionView } from '../../../../../src/server/headlessProtocolViews';
import type {
  HeadlessSessionHost,
  HeadlessSessionHostOptions,
} from '../../../../../src/systems/main/types/headlessSessionHost';
import type { DirectHarnessFrame } from '../../../../../src/types/server/directHarnessRuntime';
import { scopePlugin } from '../../../../support/effectPlugin';

bindGenerationContext(createNodePlatform().asyncContext);
type SelectionListener = Parameters<NonNullable<HeadlessSessionHost['onSelection']>>[0];

/** Hub profile tracking reads only the profile axis of a selection. */
function selected(profile?: string): Parameters<SelectionListener>[0] {
  return (profile === undefined ? {} : { profile }) as Parameters<SelectionListener>[0];
}

function host() {
  let resolveExit: ((code: number) => void) | undefined;
  let presentationListener: ((frame: DirectHarnessFrame) => void) | undefined;
  const runtime = {
    exited: new Promise<number>((resolve) => {
      resolveExit = resolve;
    }),
    readSessionMetadata: async () => ({}),
    customSnapshot: async () => ({ available: false }),
    readResumeStatistics: async () => undefined,
  } as unknown as HeadlessSessionHost['runtime'];
  return {
    host: {
      runtime,
      host: undefined,
      toolSurface: {} as HeadlessSessionHost['toolSurface'],
      mcpSurface: {} as HeadlessSessionHost['mcpSurface'],
      preparePackages: async () => {},
      activatePackages: async () => undefined,
      canDispatch: () => true,
      onPresentationFrame: (listener) => {
        presentationListener = listener;
        return () => {
          if (presentationListener === listener) presentationListener = undefined;
        };
      },
      respondToExtensionUi: () => false,
      dispose: vi.fn(async () => undefined),
    } satisfies HeadlessSessionHost,
    exit(code = 0) {
      resolveExit?.(code);
    },
    emitFrame(frame: DirectHarnessFrame) {
      presentationListener?.(frame);
    },
  };
}

describe('createHeadlessHub', () => {
  it('projects only live reachable peers and drops stale capabilities and reporting on revocation', async () => {
    const anchor = 'app';
    const member = 'docs';
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      coordinationPolicy: ({ source, target, workspaces }) => {
        const edge = workspaces.find((workspace) => workspace.id === source.workspaceId)?.reportsTo;
        return edge !== undefined && !edge.suspended && edge.workspaceId === target.workspaceId;
      },
      communicationPolicy: ({ source, target, workspaces }) =>
        workspaces.some((workspace) => {
          if (!workspace.reportsTo || workspace.reportsTo.suspended) return false;
          const endpoints = [source.workspaceId, target.workspaceId];
          return endpoints.includes(workspace.id) && endpoints.includes(workspace.reportsTo.workspaceId);
        }),
    });
    try {
      hub.registerWorkspace({ id: anchor, root: '/repo/app' });
      hub.registerWorkspace({ id: member, root: '/repo/docs', reportsTo: { workspaceId: anchor } });
      hub.registerWorkspace({ id: 'unrelated', root: '/another' });
      const allowed = { kind: 'skill', source: '@a/docs', name: 'review-docs' } as const;
      const shadowed = { kind: 'skill', source: '@other/docs', name: allowed.name } as const;
      const restricted = { kind: 'tool', source: '@a/docs', name: 'internal' } as const;
      let ready = true;
      const add = (id: string, workspaceId: string, bot?: Record<string, never>) => {
        hub.register({
          id,
          name: id,
          workspaceId,
          cwd: '/repo',
          createdAt: 'now',
          ...(bot === undefined ? {} : { bot }),
          host: {
            ...host().host,
            host: {
              inspectCapabilities: () => ({
                ready,
                revision: 1,
                capabilities: [
                  { ...allowed, active: true, discoverable: true, description: 'Do not expose descriptions' },
                  { ...shadowed, active: false, discoverable: false },
                  { ...restricted, active: true, discoverable: false },
                ],
              }),
            } as unknown as NonNullable<HeadlessSessionHost['host']>,
          },
        });
        return hub.sessionService.bindCommunication!(id);
      };
      const caller = add('caller', anchor, {});
      const peer = add('reviewer', member);
      add('hidden', 'unrelated').onPeerReady(() => undefined);
      const profile = { catalogKey: '/repo/ada', label: 'Ada', capabilities: [allowed, shadowed, restricted] };
      await caller.setPeerProfile!(profile);
      await peer.setPeerProfile!(profile);
      expect(caller.readPeerGraph!().peers.map(({ sessionId }) => sessionId)).toEqual(['caller']);
      peer.onPeerReady(() => undefined);
      const snapshot = caller.readPeerGraph!();
      expect(snapshot.peers).toHaveLength(2);
      expect(snapshot.peers[0]).toMatchObject({ self: true, trustedAssistant: true });
      expect(snapshot.peers[0]).not.toHaveProperty('bot');
      expect(snapshot.peers[1]).toMatchObject({ coordinated: true, capabilities: { applied: [allowed] } });
      expect(snapshot.peers[1]?.trustedAssistant).toBeUndefined();
      expect(snapshot.peers[0]?.profile?.id).not.toBe(snapshot.peers[1]?.profile?.id);
      expect(JSON.stringify(snapshot)).not.toMatch(/hidden|description|\/repo\//u);
      ready = false;
      expect(caller.readPeerGraph!().peers[1]?.capabilities).toEqual({ configured: profile.capabilities });
      await peer.setPeerProfile!(undefined);
      expect(caller.readPeerGraph!().peers[1]?.profile).toBeUndefined();
      hub.registerWorkspace({ id: member, root: '/repo/docs', reportsTo: { workspaceId: anchor, suspended: true } });
      expect(caller.readPeerGraph!().peers.map(({ sessionId }) => sessionId)).toEqual(['caller']);
      expect(caller.publish('reviewer', 'note', {})).toBe(false);
      expect(snapshot.peers[1]?.capabilities.applied).toEqual([allowed]);
    } finally {
      await hub.close();
    }
  });
  it('keeps delivery metadata on local events, never on the legacy presentation frame', async () => {
    const session = host();
    const localization = { title: { key: 'notice.title', fallback: 'Approval needed' } };
    const takeNotificationLocalization = vi.fn(() => localization);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: { ...session.host, takeNotificationLocalization },
    });
    const seen = vi.fn();
    hub.directEvents.subscribe(PO_SESSION_NOTIFICATION_EVENT, 'one', seen);
    const local = vi.fn();
    hub.onEvent(local);
    const ref = { kind: 'approval', id: 'a1' };
    const data = createPoNotificationEntryData({ body: 'Calendar request', attention: true, ref })!;
    const frame = { type: 'entry_appended', entry: { type: 'custom', id: 'e1', customType: 'po-notification', data } };
    session.emitFrame(frame);
    expect(takeNotificationLocalization).toHaveBeenCalledExactlyOnceWith(ref);
    expect(seen).toHaveBeenCalledExactlyOnceWith({ entryId: 'e1', data, localization });
    expect(local).toHaveBeenCalledExactlyOnceWith({ kind: 'frame', sessionId: 'one', frame, localization });
    const emitted = local.mock.calls[0]?.[0].frame;
    expect(isPoNotificationEntryData(emitted.entry.data)).toBe(true);
    expect(emitted).toEqual(frame);
    expect(JSON.stringify(emitted)).not.toContain('localization');
    await hub.close();
  });

  it('admits synchronous presentation replay only after publishing the initial compositions', async () => {
    const session = host();
    const webComposition = { id: 'web-full' } as never;
    const nativeComposition = { id: 'native-full' } as never;
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      publishSessionCompositions: () => ({ webComposition, nativeComposition }),
    });
    const upserts: unknown[] = [];
    const events: string[] = [];
    hub.onEvent((event) => {
      events.push(event.kind);
      if (event.kind === 'upsert') upserts.push(event.session);
    });
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: {
        ...session.host,
        onPresentationFrame(listener) {
          const stop = session.host.onPresentationFrame(listener);
          session.emitFrame({
            type: 'extension_ui_request',
            method: 'setStatus',
            statusKey: 'plan',
            statusText: 'Debug',
          });
          session.emitFrame({ type: 'extension_ui_request', method: 'select', id: 'q1', title: 'Pick' });
          return stop;
        },
        onSelection(listener) {
          listener({ preset: 'full', activeLayers: [], domains: [] } as Parameters<SelectionListener>[0]);
          return () => undefined;
        },
      },
    });
    expect(events).toEqual(['upsert', 'upsert', 'frame', 'upsert']);
    for (const summary of upserts)
      expect(summary).toEqual(expect.objectContaining({ webComposition, nativeComposition }));
    expect(upserts.at(-1)).toEqual(expect.objectContaining({ awaitingInput: true }));
    session.emitFrame({ type: 'agent_start' });
    expect(upserts).toHaveLength(4);
    expect(upserts.at(-1)).toEqual(expect.objectContaining({ webComposition, nativeComposition, everPrompted: true }));
    await hub.close();
  });
  it('delivers ephemeral direct events only to current subscribers without stale replay', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    try {
      const seen = vi.fn();
      const late = vi.fn();
      hub.directEvents.publish('transient', 'one', 'previous');
      hub.directEvents.subscribe('transient', 'one', seen);
      hub.directEvents.publish('transient', 'one', 'private', { retain: false });
      hub.directEvents.subscribe('transient', 'one', late, { replayLatest: true });
      expect(seen).toHaveBeenCalledWith('private');
      expect(late).not.toHaveBeenCalled();
    } finally {
      await hub.close();
    }
  });

  it('publishes replayable attention without options and retains the dialog until answered', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    const seen: PoSessionAttention[] = [];
    hub.directEvents.subscribe(PO_SESSION_ATTENTION_EVENT, 'one', (payload) =>
      seen.push(payload as PoSessionAttention),
    );
    session.emitFrame({ type: 'agent_start' });
    expect(seen.at(-1)).toEqual({ name: 'One', phase: 'turn', awaitingInput: false });
    const dialog = { id: 'q1', title: 'Pick', message: 'Which?', purpose: 'feedback' };
    session.emitFrame({ type: 'extension_ui_request', method: 'select', ...dialog, options: ['secret'] });
    expect(seen.at(-1)).toEqual({ name: 'One', phase: 'turn', awaitingInput: true, dialog });
    session.emitFrame({ type: 'message_end' });
    expect(seen.at(-1)?.dialog).toEqual(dialog);
    const replay = vi.fn();
    hub.directEvents.subscribe(PO_SESSION_ATTENTION_EVENT, 'one', replay, { replayLatest: true });
    expect(replay).toHaveBeenCalledWith(seen.at(-1));
    session.emitFrame({ type: 'extension_ui_answered', id: 'q1' });
    expect(seen.at(-1)).toEqual({ name: 'One', phase: 'turn', awaitingInput: false });
    session.emitFrame({
      type: 'extension_ui_request',
      method: 'confirm',
      id: 'approval',
      title: 'Allow?',
      options: ['secret'],
    });
    expect(seen.at(-1)?.dialog).toEqual({ id: 'approval', title: 'Allow?' });
    session.emitFrame({ type: 'agent_settled' });
    expect(seen.at(-1)).toEqual({
      name: 'One',
      phase: 'idle',
      awaitingInput: false,
      settledAt: expect.any(String),
      idleEpoch: expect.any(String),
    });
    await hub.close();
  });

  it('marks a session working when it joins a run whose start it missed', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    try {
      hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
      const seen: PoSessionAttention[] = [];
      hub.directEvents.subscribe(PO_SESSION_ATTENTION_EVENT, 'one', (payload) =>
        seen.push(payload as PoSessionAttention),
      );
      const update = (operation: unknown) =>
        session.emitFrame({
          type: 'lifecycle_update',
          lifecycle: { revision: 1, operation, paused: false, queue: [] },
        });

      update(null);
      update({ id: 'op-1', kind: 'run', status: 'settling' });
      update({ id: 'op-1', kind: 'compaction', status: 'open' });
      expect(seen).toEqual([]);

      update({ id: 'op-1', kind: 'run', status: 'open' });
      expect(seen).toEqual([{ name: 'One', phase: 'turn', awaitingInput: false }]);

      // Later updates of the same run change nothing, and settling still ends it.
      update({ id: 'op-1', kind: 'run', status: 'open' });
      expect(seen).toHaveLength(1);
      session.emitFrame({ type: 'agent_settled' });
      expect(seen.at(-1)).toMatchObject({ phase: 'idle' });
    } finally {
      await hub.close();
    }
  });
  it('publishes replayable group state at registration and clears it on close without emitting attention', async () => {
    const first = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const attention = vi.fn();
    const seen: PoSessionGroups[] = [];
    hub.directEvents.subscribe(PO_SESSION_ATTENTION_EVENT, 'one', attention);
    hub.directEvents.subscribe(PO_SESSION_GROUPS_EVENT, 'one', (payload) => seen.push(payload as PoSessionGroups));

    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', groups: ['ops'], host: first.host });
    expect(attention).not.toHaveBeenCalled();
    expect(seen).toEqual([{ name: 'One', groups: ['ops'] }]);

    const lateReplay = vi.fn();
    hub.directEvents.subscribe(PO_SESSION_GROUPS_EVENT, 'one', lateReplay, { replayLatest: true });
    expect(lateReplay).toHaveBeenCalledWith({ name: 'One', groups: ['ops'] });

    first.emitFrame({ type: 'session_info_changed', name: 'Renamed' });
    first.emitFrame({ type: 'session_groups_changed', groups: [] });
    expect(seen.slice(-2)).toEqual([
      { name: 'Renamed', groups: ['ops'] },
      { name: 'Renamed', groups: [] },
    ]);

    await hub.closeSession('one');
    const afterClose = vi.fn();
    hub.directEvents.subscribe(PO_SESSION_GROUPS_EVENT, 'one', afterClose, { replayLatest: true });
    expect(afterClose).not.toHaveBeenCalled();

    const second = host();
    hub.register({ id: 'one', name: 'Fresh', cwd: '/repo', createdAt: 'now', groups: ['dev'], host: second.host });
    expect(afterClose).toHaveBeenCalledTimes(1);
    expect(afterClose).toHaveBeenLastCalledWith({ name: 'Fresh', groups: ['dev'] });
    await hub.close();
  });

  it('commits role settings before publication, including dormant removal, and fails closed on stale assignment', async () => {
    const write = vi.fn(async ({ expectedRevision }: { expectedRevision: number }) => ({
      ok: true,
      revision: expectedRevision + 1,
    }));
    const managerCreate = async ({ sessionId }: { sessionId: string }) => {
      const h = host().host;
      const runtime = h.runtime as unknown as Record<string, unknown>;
      runtime.readSessionMetadata = async () => (sessionId === 'new' ? {} : { bot: {}, botRevision: 3 });
      runtime.setAssistant = write;
      return h;
    };
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create: managerCreate, closeSession: vi.fn(async () => undefined) } as never,
    });
    const create = (sessionId: string, reconcileAssistant: unknown) =>
      hub.create({ sessionId, sessionName: sessionId, cwd: '/repo', reconcileAssistant } as never);
    await expect(create('new', { settings: {}, expectedRevision: 0, revision: 1 })).resolves.toMatchObject({
      bot: {},
      botRevision: 1,
    });
    const cleared = await create('removed', { settings: null, revision: 4 });
    expect(cleared.bot).toBeUndefined();
    expect(cleared.botRevision).toBe(4);
    await expect(create('stale', { settings: {}, expectedRevision: 0, revision: 1 })).rejects.toThrow(
      'assistant settings changed',
    );
    expect(hub.session('stale')).toBeUndefined();
    expect(write.mock.calls).toEqual([[{ bot: {}, expectedRevision: 0 }], [{ bot: null, expectedRevision: 3 }]]);
    await hub.close();
  });

  it('resolves a created session profile with its admitted config home and keeps the locators private', async () => {
    const configHomeDirectory = '/private/admitted-home';
    const configEnvironment = Object.freeze({ PO_HOME: '/private/checkout/.po/test', PO_ENVIRONMENT: 'test' });
    const icon = `data:image/png;base64,${Buffer.from('portrait').toString('base64')}`;
    const resolveSessionProfileIdentity = vi.fn(async ({ session }: { session: { configHomeDirectory?: string } }) =>
      session.configHomeDirectory === undefined
        ? ({ kind: 'indeterminate' } as const)
        : ({ kind: 'resolved', identity: { displayName: 'Po', icon } } as const),
    );
    const onNotice = vi.fn();
    const managerCreate = async () => ({
      ...host().host,
      onSelection: (listener: SelectionListener) => {
        listener(selected('po'));
        return () => undefined;
      },
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create: managerCreate, closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      resolveSessionProfileIdentity,
      onNotice,
    });
    await hub.create({
      sessionId: 'home',
      sessionName: 'Po',
      cwd: '/repo',
      configHomeDirectory,
      configEnvironment,
    } as never);

    expect(resolveSessionProfileIdentity.mock.calls[0]?.[0].session).toMatchObject({
      configHomeDirectory,
      configEnvironment,
    });
    await vi.waitFor(() => expect(hub.session('home')?.profile?.iconVersion).toMatch(/^[0-9a-f]{12}$/u));
    expect(hub.sessionAvatar('home')?.bytes).toEqual(new TextEncoder().encode('portrait'));

    const session = hub.session('home')!;
    const shared = JSON.stringify([sessionView(session), scopeOf(session), onNotice.mock.calls]);
    expect(shared).not.toContain('/private/');
    expect(shared).not.toMatch(/configHomeDirectory|configEnvironment|PO_HOME|PO_ENVIRONMENT/u);
    await hub.close();
  });

  it('reconciles dormant groups before registration and initial group publication', async () => {
    const published: Record<string, PoSessionGroups[]> = { edited: [], cleared: [], kept: [] };
    const setGroupsCalls: Array<{ id: string; groups: readonly string[] }> = [];
    const managerCreate = vi.fn(async (opts: { sessionId: string }) => {
      const h = host().host;
      const runtime = h.runtime as unknown as Record<string, unknown>;
      runtime.readSessionMetadata = async () => ({ groups: ['stale'] });
      runtime.setGroups = vi.fn(async (groups: readonly string[]) => {
        setGroupsCalls.push({ id: opts.sessionId, groups: [...groups] });
      });
      return h;
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create: managerCreate, closeSession: vi.fn(async () => undefined) } as never,
    });
    for (const id of ['edited', 'cleared', 'kept']) {
      hub.directEvents.subscribe(PO_SESSION_GROUPS_EVENT, id, (payload) =>
        published[id]!.push(payload as PoSessionGroups),
      );
    }

    await hub.create({
      sessionId: 'edited',
      sessionName: 'Edited',
      cwd: '/repo',
      reconcileGroups: ['fresh'],
    } as never);
    await hub.create({
      sessionId: 'cleared',
      sessionName: 'Cleared',
      cwd: '/repo',
      reconcileGroups: [],
    } as never);
    await hub.create({
      sessionId: 'kept',
      sessionName: 'Kept',
      cwd: '/repo',
    } as never);

    expect(setGroupsCalls).toEqual([
      { id: 'edited', groups: ['fresh'] },
      { id: 'cleared', groups: [] },
    ]);
    expect(published.edited).toEqual([{ name: 'Edited', groups: ['fresh'] }]);
    expect(published.cleared).toEqual([{ name: 'Cleared', groups: [] }]);
    expect(published.kept).toEqual([{ name: 'Kept', groups: ['stale'] }]);
    expect(hub.session('edited')?.groups).toEqual(['fresh']);
    expect(hub.session('cleared')?.groups).toEqual([]);
    expect(hub.session('kept')?.groups).toEqual(['stale']);
    await hub.close();
  });

  it('marks an idle session waiting on the idle check notice only, and clears it on the next run', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    const seen: PoSessionAttention[] = [];
    hub.directEvents.subscribe(PO_SESSION_ATTENTION_EVENT, 'one', (payload) =>
      seen.push(payload as PoSessionAttention),
    );
    const notice = (id: string, ref?: { kind: string; id: string }) => ({
      type: 'entry_appended',
      entry: {
        type: 'custom',
        id,
        customType: 'po-notification',
        data: {
          version: 1,
          title: 'Po needs your input',
          subtitle: '',
          body: 'Pick one',
          level: 'info',
          attention: true,
          ...(ref ? { ref } : {}),
        },
      },
    });

    const frames: Record<string, unknown>[] = [];
    const published = vi.fn();
    hub.onEvent((event) => {
      if (event.kind === 'frame') frames.push(event.frame);
    });
    hub.directEvents.subscribe(PO_SESSION_NOTIFICATION_EVENT, 'one', published);
    session.emitFrame({ type: 'agent_settled' });
    const stale = notice('late', { kind: 'idle-feedback', id: seen.at(-1)!.idleEpoch! });
    session.emitFrame({ type: 'agent_start' });
    session.emitFrame(stale);
    expect(hub.session('one')?.awaitingInput).toBe(false);
    expect(seen.at(-1)?.idleEpoch).toBeUndefined();

    session.emitFrame({ type: 'agent_settled' });
    session.emitFrame(stale);
    expect(hub.session('one')?.awaitingInput).toBe(false);
    expect(frames).toEqual([]);
    expect(published).not.toHaveBeenCalled();

    const approval = notice('approval', { kind: 'approval', id: 'a1' });
    const explicit = notice('explicit', { kind: 'feedback', id: 'q1' });
    session.emitFrame(approval);
    session.emitFrame(explicit);
    expect(hub.session('one')?.awaitingInput).toBe(false);

    const ref = { kind: 'idle-feedback', id: seen.at(-1)!.idleEpoch! };
    expect(ref.id).not.toBe(stale.entry.data.ref?.id);
    const fresh = notice('ask', ref);
    session.emitFrame(fresh);
    expect(hub.session('one')?.awaitingInput).toBe(true);
    expect(seen.at(-1)).toMatchObject({ phase: 'idle', awaitingInput: true });
    expect(published.mock.calls.map(([entry]) => entry.entryId)).toEqual(['approval', 'explicit', 'ask']);

    session.emitFrame({ type: 'agent_start' });
    session.emitFrame({ type: 'agent_start' });
    expect(hub.session('one')?.awaitingInput).toBe(false);
    expect(seen.at(-1)).toMatchObject({ phase: 'turn', awaitingInput: false });
    expect(frames).toEqual([approval, explicit, fresh, { type: 'idle_notice_invalidated', ref }]);
    await hub.close();
  });

  it('includes the parent session in attention projections', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      id: 'child',
      parentSessionId: 'parent',
      name: 'Child',
      cwd: '/repo',
      createdAt: 'now',
      host: session.host,
    });
    const seen = vi.fn();
    hub.directEvents.subscribe(PO_SESSION_ATTENTION_EVENT, 'child', seen);
    session.emitFrame({ type: 'agent_start' });
    expect(seen).toHaveBeenCalledWith({
      name: 'Child',
      parentSessionId: 'parent',
      phase: 'turn',
      awaitingInput: false,
    });
    await hub.close();
  });

  it('carries only a valid approval envelope on attention and the hub frame', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    const seen: PoSessionAttention[] = [];
    hub.directEvents.subscribe(PO_SESSION_ATTENTION_EVENT, 'one', (payload) =>
      seen.push(payload as PoSessionAttention),
    );
    const frames: Record<string, unknown>[] = [];
    hub.onEvent((event) => {
      if (event.kind === 'frame') frames.push(event.frame);
    });
    const approval = {
      id: 'a1',
      toolCallId: 'call-1',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'human',
      title: 'Send',
      summary: 'to ann',
    };
    const request = { type: 'extension_ui_request', method: 'select', id: 'q1', title: 'Send', options: ['Approve'] };
    session.emitFrame({ ...request, approval: { ...approval, args: 'secret' } });
    expect(seen.at(-1)?.dialog).toEqual({ id: 'q1', title: 'Send', approval });
    expect(frames.at(-1)).toEqual({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'select',
      title: 'Send',
      approval,
    });
    session.emitFrame({ ...request, id: 'q2', approval: { ...approval, requirement: 'maybe' } });
    expect(seen.at(-1)?.dialog).toEqual({ id: 'q2', title: 'Send' });
    expect(frames.at(-1)).not.toHaveProperty('approval');
    await hub.close();
  });
  it('tracks prompt and extension input phases without changing phase on ordinary messages', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      updatedAt: 'later',
      phase: 'retry',
      phaseSince: 'earlier',
      pendingMessageCount: 2,
      everPrompted: true,
      awaitingInput: false,
      host: session.host,
    });
    const communication = hub.sessionService.bindCommunication!('one');
    expect(communication.sessionName).toBe('One');
    expect(hub.snapshot()[0]).toMatchObject({ phase: 'retry', phaseSince: 'earlier', pendingMessageCount: 2 });
    expect(() => hub.register({ id: 'one', name: 'Again', cwd: '/repo', createdAt: 'now', host: host().host })).toThrow(
      'already registered',
    );
    session.emitFrame({ type: 'extension_ui_request', method: 'notify' });
    expect(hub.session('one')?.awaitingInput).toBe(false);
    session.emitFrame({ type: 'extension_ui_request', method: 'select' });
    expect(hub.session('one')?.awaitingInput).toBe(true);
    session.emitFrame({ type: 'message_end', message: { role: 'assistant' } });
    expect(hub.session('one')?.phase).toBe('retry');
    expect(hub.session('one')?.awaitingInput).toBe(true);
    session.emitFrame({ type: 'session_info_changed', name: 'Renamed' });
    expect(hub.session('one')?.name).toBe('Renamed');
    expect(communication.sessionName).toBe('Renamed');
    session.emitFrame({ type: 'extension_ui_answered' });
    expect(hub.session('one')?.awaitingInput).toBe(false);
    session.emitFrame({ type: 'agent_start' });
    expect(hub.session('one')).toMatchObject({ phase: 'turn', everPrompted: true });
    session.emitFrame({ type: 'extension_ui_request', method: 'editor' });
    session.emitFrame({ type: 'agent_settled' });
    expect(hub.session('one')).toMatchObject({
      phase: 'idle',
      awaitingInput: false,
      lastSettledAt: expect.any(String),
    });
    await hub.close();
    expect(() =>
      hub.register({ id: 'later', name: 'Later', cwd: '/repo', createdAt: 'now', host: host().host }),
    ).toThrow('closed');
  });

  it('publishes background ownership independently of turns and ignores removed hosts', async () => {
    const session = host();
    let publish!: (active: boolean | null) => void;
    const stop = vi.fn();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
    });
    let jobs: { name: string; since: number }[] | undefined;
    const updates: Array<boolean | null | undefined> = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert') updates.push(event.session.backgroundWorkActive);
    });
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: {
        ...session.host,
        get backgroundJobs() {
          return jobs;
        },
        onBackgroundWork(listener) {
          publish = listener;
          listener(true);
          return stop;
        },
      },
    });
    expect(updates).toEqual([true]);
    expect(hub.snapshot()[0]).toMatchObject({ phase: 'idle', backgroundWorkActive: true });
    publish(true);
    expect(updates).toEqual([true]);
    jobs = [{ name: 'Build', since: 100 }];
    publish(true);
    expect(updates).toEqual([true, true]);
    expect(hub.snapshot()[0]?.backgroundJobs).toEqual(jobs);
    session.emitFrame({ type: 'agent_start' });
    session.emitFrame({ type: 'agent_settled' });
    expect(hub.session('one')).toMatchObject({ phase: 'idle', backgroundWorkActive: true });
    updates.length = 0;
    jobs = undefined;
    publish(null);
    expect(hub.snapshot()[0]?.backgroundJobs).toBeUndefined();
    publish(null);
    publish(false);
    expect(updates).toEqual([null, false]);
    await hub.sessionService.close('one');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(hub.session('one')).toBeUndefined();
    publish(true);
    expect(hub.session('one')).toBeUndefined();
    hub.register({ id: 'one', name: 'Replacement', cwd: '/repo', createdAt: 'later', host: host().host });
    publish(true);
    expect(hub.session('one')?.backgroundWorkActive).toBeUndefined();
    await hub.close();
    publish(true);
    expect(hub.snapshot()).toEqual([]);
  });

  it('forwards a trimmed dialog request after the upsert that marks the session as waiting', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));
    session.emitFrame({ type: 'agent_start' });
    events.length = 0;
    session.emitFrame({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'select',
      title: 'Pick one',
      message: 'Which?',
      options: ['a', 'b'],
    });
    session.emitFrame({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'hi' });
    expect(events).toEqual([
      { kind: 'upsert', session: expect.objectContaining({ phase: 'turn', awaitingInput: true }) },
      {
        kind: 'frame',
        sessionId: 'one',
        frame: { type: 'extension_ui_request', id: 'q1', method: 'select', title: 'Pick one', message: 'Which?' },
      },
      { kind: 'upsert', session: expect.objectContaining({ awaitingInput: true }) },
    ]);
    await hub.close();
  });

  it('forwards a po-notification entry without touching the session summary', async () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));
    const notice = {
      type: 'entry_appended',
      entry: { type: 'custom', id: 'e1', customType: 'po-notification', data: { body: 'done' } },
    };
    session.emitFrame(notice);
    session.emitFrame({ type: 'entry_appended', entry: { type: 'custom', id: 'e2', customType: 'other', data: {} } });
    session.emitFrame({ type: 'message_update' });
    expect(events).toEqual([{ kind: 'frame', sessionId: 'one', frame: notice }]);
    await hub.close();
  });

  it.each([undefined, 'parent'])(
    'publishes valid attention entries live with parent %s and preserves their frames',
    async (parentSessionId) => {
      const session = host();
      const hub = createHeadlessHub({
        platform: createNodePlatform(),
        manager: { closeSession: vi.fn(async () => undefined) } as never,
      });
      hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host, parentSessionId });
      const scopeSeen = vi.fn();
      hub.registerChannel({
        frameType: 'parent-check',
        start: () => ({ payloadFor: () => undefined, sessionAdded: scopeSeen, close() {} }),
      });
      expect(scopeSeen).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'one', ...(parentSessionId ? { parentSessionId } : {}) }),
      );
      const seen = vi.fn();
      hub.directEvents.subscribe(PO_SESSION_NOTIFICATION_EVENT, 'one', seen);
      const frames: unknown[] = [];
      hub.onEvent((event) => {
        if (event.kind === 'frame') frames.push(event.frame);
      });
      const data = { version: 1, title: 'Review', subtitle: '', body: 'Please review', level: 'info', attention: true };
      const attention = {
        type: 'entry_appended',
        entry: { type: 'custom', id: 'e1', customType: 'po-notification', data },
      };
      const ordinary = {
        ...attention,
        entry: { ...attention.entry, id: 'e2', data: { ...data, attention: undefined } },
      };
      const invalid = { ...attention, entry: { ...attention.entry, id: 'e3', data: { ...data, level: 'invalid' } } };
      const missingId = { ...attention, entry: { type: 'custom', customType: 'po-notification', data } };
      for (const frame of [attention, ordinary, invalid, missingId]) session.emitFrame(frame);
      expect(seen).toHaveBeenCalledExactlyOnceWith({ entryId: 'e1', data });
      expect(frames).toEqual([attention, ordinary, invalid, missingId]);
      const replay = vi.fn();
      hub.directEvents.subscribe(PO_SESSION_NOTIFICATION_EVENT, 'one', replay);
      expect(replay).not.toHaveBeenCalled();
      await hub.close();
    },
  );

  it('raises revision topics above the start time and announces each bump', async () => {
    const before = Date.now();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));
    hub.bumpRevision?.('host:remote');
    hub.bumpRevision?.('host:remote');
    hub.bumpRevision?.('workspace:w1:calendar');
    const revisions = hub.revisions?.() ?? {};
    // A restarted host starts above any value an old client still holds.
    expect(revisions['host:remote']).toBe(revisions['workspace:w1:calendar']! + 1);
    expect(revisions['workspace:w1:calendar']).toBeGreaterThan(before);
    expect(events).toEqual([{ kind: 'revisions' }, { kind: 'revisions' }, { kind: 'revisions' }]);
    await hub.close();
  });
  it('raises a mount composition revision only when touched and announces it', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));
    hub.touchCompositions?.([]);
    expect(events).toEqual([]);
    hub.touchCompositions?.([{ scope: 'host' }, { scope: 'workspace', workspaceId: 'w1' }]);
    hub.touchCompositions?.([{ scope: 'host' }]);
    expect(hub.compositionRevisions?.()).toEqual({ host: 2, 'workspace:w1': 1 });
    expect(events).toEqual([{ kind: 'compositions' }, { kind: 'compositions' }]);
    await hub.close();
  });
  it('publishes pending setup changes in live upserts, including removal', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const updates: unknown[] = [];
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.onEvent((event) => {
      if (event.kind === 'upsert') updates.push(event.session.pendingSetups);
    });
    const setup = { id: 'child', name: 'Child', createdAt: 'now', status: 'failed' as const };
    hub.setPendingSessionSetups?.('one', [setup]);
    hub.setPendingSessionSetups?.('one', []);
    expect(updates).toEqual([[setup], []]);
    await hub.close();
  });

  it('does not retain setup state after close or for an unknown session', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const setup = { id: 'child', name: 'Child', createdAt: 'now' };
    const register = () => hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.setPendingSessionSetups?.('one', [setup]);
    register();
    expect(hub.session('one')?.pendingSetups).toBeUndefined();
    hub.setPendingSessionSetups?.('one', [setup]);
    await hub.closeSession('one');
    register();
    expect(hub.session('one')?.pendingSetups).toBeUndefined();
    await hub.close();
  });

  it('publishes a session activity line in live upserts, skips unchanged ones, and clears it', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const updates: unknown[] = [];
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.onEvent((event) => {
      if (event.kind === 'upsert') updates.push(event.session.activity);
    });
    const activity = { label: 'workflow · build', since: '2026-01-01T00:00:00.000Z' };
    hub.setSessionActivity?.('one', activity);
    hub.setSessionActivity?.('one', { ...activity });
    hub.setSessionActivity?.('one', { label: 'x'.repeat(200), attention: true });
    hub.setSessionActivity?.('one', undefined);
    hub.setSessionActivity?.('missing', activity);
    expect(updates).toEqual([activity, { label: 'x'.repeat(80), attention: true }, undefined]);
    expect(hub.session('one')?.activity).toBeUndefined();
    await hub.close();
  });

  it('publishes independent voicePresence, keeps at most one Live owner atomically, and clears on close', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'a', name: 'A', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.register({ id: 'b', name: 'B', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.register({ id: 'c', name: 'C', cwd: '/repo', createdAt: 'now', host: host().host });
    const activity = { label: 'workflow · build', since: '2026-01-01T00:00:00.000Z' };
    hub.setSessionActivity?.('a', activity);
    const events: Array<{ id: string; voicePresence: unknown }> = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert') events.push({ id: event.session.id, voicePresence: event.session.voicePresence });
    });

    hub.setSessionVoicePresence?.('a', { mode: 'live', state: 'active' });
    hub.setSessionVoicePresence?.('a', { mode: 'live', state: 'active' }); // unchanged deduped
    expect(hub.session('a')?.voicePresence).toEqual({ mode: 'live', state: 'active' });
    expect(hub.session('a')?.activity).toEqual(activity); // never clobbered

    hub.setSessionVoicePresence?.('c', { mode: 'daily', state: 'muted' });
    expect(hub.session('a')?.voicePresence).toEqual({ mode: 'live', state: 'active' });
    expect(hub.session('c')?.voicePresence).toEqual({ mode: 'daily', state: 'muted' });

    // Moving Live to B clears A atomically without clearing Daily on C.
    hub.setSessionVoicePresence?.('b', { mode: 'live', state: 'connecting' });
    expect(hub.session('a')?.voicePresence).toBeUndefined();
    expect(hub.session('b')?.voicePresence).toEqual({ mode: 'live', state: 'connecting' });
    expect(hub.session('c')?.voicePresence).toEqual({ mode: 'daily', state: 'muted' });
    expect(hub.session('a')?.activity).toEqual(activity);

    hub.setSessionVoicePresence?.('b', undefined);
    hub.setSessionVoicePresence?.('missing', { mode: 'live', state: 'active' });
    expect(hub.session('b')?.voicePresence).toBeUndefined();
    expect(events).toEqual([
      { id: 'a', voicePresence: { mode: 'live', state: 'active' } },
      { id: 'c', voicePresence: { mode: 'daily', state: 'muted' } },
      { id: 'a', voicePresence: undefined },
      { id: 'b', voicePresence: { mode: 'live', state: 'connecting' } },
      { id: 'b', voicePresence: undefined },
    ]);
    await hub.closeSession('c');
    expect(hub.session('c')?.voicePresence).toBeUndefined();
    hub.register({ id: 'c', name: 'C', cwd: '/repo', createdAt: 'now', host: host().host });
    expect(hub.session('c')?.voicePresence).toBeUndefined();
    await hub.close();
  });

  it('publishes only changed identities, keeps them while a session sleeps, and forgets a deleted session', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      dormantSessions: () => [
        { sessionId: 'asleep', workspaceId: 'w', cwd: '/repo', name: 'Asleep', createdAt: 'now' },
      ],
    });
    for (const id of ['one', 'two']) hub.register({ id, name: id, cwd: '/repo', createdAt: 'now', host: host().host });
    const events: unknown[] = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert') events.push([event.session.id, event.session.identity?.position?.title]);
      if (event.kind === 'dormant_changed') events.push([event.sessionId, 'dormant']);
    });
    const director = { position: { id: 'p1', title: 'Director' } };
    const analyst = { position: { id: 'p2', title: 'Analyst' } };
    const chart = new Map([
      ['one', director],
      ['asleep', analyst],
      ['missing', analyst],
    ]);
    hub.setSessionIdentities?.(chart);
    hub.setSessionIdentities?.(new Map(chart));
    expect(events).toEqual([
      ['one', 'Director'],
      ['asleep', 'dormant'],
    ]);
    expect(hub.sessionIdentity?.('asleep')).toEqual(analyst);
    // The holder is replaced: both rows change in one pass.
    hub.setSessionIdentities?.(new Map([['two', director]]));
    expect(events.slice(2)).toEqual([
      ['one', undefined],
      ['asleep', 'dormant'],
      ['two', 'Director'],
    ]);
    await hub.closeSession('two', { keepDormant: true });
    expect(hub.sessionIdentity?.('two')).toEqual(director);
    hub.register({ id: 'two', name: 'two', cwd: '/repo', createdAt: 'now', host: host().host });
    await hub.closeSession('two');
    expect(hub.sessionIdentity?.('two')).toBeUndefined();
    await hub.close();
  });

  it('publishes a pending approval count, skips unchanged counts, clears on zero, and forgets it on close', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const updates: unknown[] = [];
    const register = () => hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    register();
    hub.onEvent((event) => {
      if (event.kind === 'upsert') updates.push(event.session.pendingApprovalCount);
    });
    hub.setSessionPendingApprovals?.('one', 2);
    hub.setSessionPendingApprovals?.('one', 2);
    hub.setSessionPendingApprovals?.('one', 0);
    hub.setSessionPendingApprovals?.('one', 1.5);
    hub.setSessionPendingApprovals?.('missing', 3);
    expect(updates).toEqual([2, undefined]);
    hub.setSessionPendingApprovals?.('one', 1);
    expect(hub.snapshot()[0]?.pendingApprovalCount).toBe(1);
    await hub.closeSession('one');
    register();
    expect(hub.session('one')?.pendingApprovalCount).toBeUndefined();
    await hub.close();
  });
  it('stores per-source pendingAsks, keeps them across dormant close, and clears them in forgetSessionMetadata', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const updates: Array<Readonly<Record<string, number>> | undefined> = [];
    const register = () => hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    register();
    hub.onEvent((event) => {
      if (event.kind === 'upsert') updates.push(event.session.pendingAsks);
    });
    hub.setSessionPendingAsks?.('one', 1, 'review');
    hub.setSessionPendingAsks?.('one', 1, 'review');
    hub.setSessionPendingAsks?.('one', 2, 'goal');
    hub.setSessionPendingAsks?.('one', 0, 'goal');
    hub.setSessionPendingAsks?.('one', 1.5, 'review');
    hub.setSessionPendingAsks?.('one', 1, '   ');
    expect(updates).toEqual([{ review: 1 }, { review: 1, goal: 2 }, { review: 1 }, undefined]);
    hub.setSessionPendingAsks?.('one', 1, 'review');
    expect(hub.snapshot()[0]?.pendingAsks).toEqual({ review: 1 });
    await hub.closeSession('one', { keepDormant: true });
    expect(hub.sessionPendingAsks?.('one')).toEqual({ review: 1 });
    hub.notifySessionDeleted('one');
    expect(hub.sessionPendingAsks?.('one')).toBeUndefined();
    register();
    hub.setSessionPendingAsks?.('one', 1, 'review');
    await hub.closeSession('one');
    expect(hub.sessionPendingAsks?.('one')).toBeUndefined();
    register();
    expect(hub.session('one')?.pendingAsks).toBeUndefined();
    await hub.close();
  });
  it.each(['boot', 'retry', 'create'] as const)('isolates only host recovery preparation: %s', async (trigger) => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const provider = makeGenerationGate();
    const lease = makeGenerationGate().admitRequest()!;
    const prepare = lease.run(async () => {
      await Promise.resolve();
      const attempt = hub.lifecycle.begin('one', trigger);
      return hub.withCreationPermit(attempt, 'ws', undefined, attempt.signal, async () =>
        provider.request('profile', () => 'ready'),
      );
    });
    lease.release();
    if (trigger === 'create') await expect(prepare).rejects.toThrow();
    else await expect(prepare).resolves.toBe('ready');
    await hub.close();
  });

  it('lets hub and direct listeners refresh after the publisher request ends', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const provider = makeGenerationGate();
    const refreshes: Promise<string>[] = [];
    const refresh = (name: string) => {
      refreshes.push(Promise.resolve().then(() => provider.request(name, () => name)));
    };
    hub.onEvent((event) => {
      if (event.kind === 'upsert') refresh('artifacts');
    });
    hub.directEvents.subscribe('updates', 'one', () => refresh('git'));
    const lease = makeGenerationGate().admitRequest()!;
    lease.run(() => {
      hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
      hub.directEvents.publish('updates', 'one', {});
    });
    lease.release();
    await expect(Promise.all(refreshes)).resolves.toEqual(['artifacts', 'git']);
    await hub.close();
  });

  it.each(['create', 'close'] as const)(
    'isolates child provider borrows during %s from the parent workflow',
    async (phase) => {
      const provider = makeGenerationGate();
      const hub = createHeadlessHub({
        platform: createNodePlatform(),
        createSession: async () => {
          if (phase === 'create') provider.admitBorrow();
          return { sessionId: 'child', cwd: '/repo' };
        },
        manager: {
          async closeSession() {
            if (phase === 'close') provider.admitBorrow();
            await provider.drain(0);
          },
        } as never,
      });
      const parent = makeGenerationGate().admitRequest()!;
      const parentProvider = makeGenerationGate();
      try {
        await parent.run(async () => {
          expect(parentProvider.admitBorrow()).toBe(true);
          const child = await hub.sessionService.create({ cwd: '/repo', name: 'Child', parentSessionId: 'parent' });
          hub.register({ id: child.sessionId, name: 'Child', cwd: '/repo', createdAt: 'now', host: host().host });
          await hub.sessionService.close(child.sessionId);
          expect(provider.open).toBe(false);
          expect(parent.signal.aborted).toBe(false);
          expect(parentProvider.isPinnedByActiveBorrowLease()).toBe(true);
        });
      } finally {
        parent.release();
        await hub.close();
      }
    },
  );

  it('does not turn an expired workflow caller into fresh session creation authority', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'child', cwd: '/repo' }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      createSession,
    });
    const parent = makeGenerationGate().admitRequest()!;
    const pending = parent.run(async () => {
      await Promise.resolve();
      return hub.sessionService.create({ cwd: '/repo', name: 'Child', parentSessionId: 'parent' });
    });
    parent.release();
    await expect(pending).rejects.toThrow('no longer active');
    expect(createSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it('keeps delivering hub and direct events after a listener throws', async () => {
    const notices: string[] = [];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      onNotice: (notice) => notices.push(notice),
    });
    const kinds: string[] = [];
    const direct: unknown[] = [];
    hub.onEvent(() => {
      throw new Error('listener broke');
    });
    hub.onEvent((event) => kinds.push(event.kind));
    hub.directEvents.subscribe('updates', 'one', () => {
      throw new Error('direct listener broke');
    });
    hub.directEvents.subscribe('updates', 'one', (payload) => direct.push(payload));
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.directEvents.publish('updates', 'one', { value: 1 });
    expect(kinds).toContain('upsert');
    expect(direct).toEqual([{ value: 1 }]);
    expect(notices).toContain('hub listener failed (Error: listener broke)');
    expect(notices).toContain('hub listener failed (Error: direct listener broke)');
    await hub.close();
  });
  it('delivers reentrant setup updates to subscribers in order', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const updates: unknown[] = [];
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.onEvent((event) => {
      if (event.kind === 'upsert' && event.session.pendingSetups?.length) hub.setPendingSessionSetups?.('one', []);
    });
    hub.onEvent((event) => {
      if (event.kind === 'upsert') updates.push(event.session.pendingSetups);
    });
    const setup = { id: 'child', name: 'Child', createdAt: 'now' };
    hub.setPendingSessionSetups?.('one', [setup]);
    expect(updates).toEqual([[setup], []]);
    await hub.close();
  });

  it('reports failed exit cleanup and rejects invalid mount and workspace operations', async () => {
    const notices: string[] = [];
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {
        closeSession: vi.fn(async () => {
          throw new Error('cleanup unavailable');
        }),
      } as never,
      onNotice: (notice) => notices.push(notice),
    });
    await expect(hub.admitWorkspace({ root: '/repo' })).rejects.toThrow('unavailable');
    await expect(hub.serveScope({ scope: 'session', sessionId: 'one', onNotice: vi.fn() })).rejects.toThrow(
      'Session packages belong to their session host.',
    );
    await expect(hub.serveScope({ scope: 'workspace', onNotice: vi.fn() })).rejects.toThrow(
      'admitted identity and root',
    );
    await hub.removeWorkspace('missing');
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    session.exit(1);
    await vi.waitFor(() => expect(notices).toContain('session one cleanup failed (cleanup unavailable)'));
    expect(hub.session('one')).toBeUndefined();
    await hub.close();
    expect((await hub.requestApi({ scope: 'host' }, 'example', new Request('http://localhost/'))).status).toBe(503);
  });

  it('confines channel writes, events, and APIs to the mounted workspace', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', cwd: '/one' }));
    const requestSessionApi = vi.fn(async () => Response.json({ ok: true }));
    const closeSession = vi.fn(async () => undefined);
    const platform = createNodePlatform();
    const hub = createHeadlessHub({
      platform,
      manager: { closeSession } as never,
      createSession,
      requestSessionApi,
    });
    hub.register({ id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: host().host });
    hub.register({ id: 'two', workspaceId: 'two', name: 'Two', cwd: '/two', createdAt: 'now', host: host().host });
    let channelHost: Parameters<PoHubChannel['start']>[0] | undefined;
    const receive = vi.fn();
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));
    hub.registerChannel(
      {
        frameType: 'workspace-only',
        receive,
        start(api) {
          channelHost = api;
          return { payloadFor: () => ({ ready: true }), close: vi.fn() };
        },
      },
      { scope: 'workspace', workspaceId: 'one' },
    );
    expect(channelHost?.homeDirectory).toBe(platform.homeDirectory);
    expect(channelHost?.sessions()).toEqual([{ sessionId: 'one', workspaceId: 'one', cwd: '/one', name: 'One' }]);
    const scopedSessions = channelHost?.sessionService;
    expect(scopedSessions).toBeDefined();
    expect(scopedSessions?.isLive('one')).toBe(true);
    expect(scopedSessions?.isLive('two')).toBe(true);
    // A workspace package may start a top-level session, placed in its own workspace.
    await expect(scopedSessions?.create({ cwd: '/one/wt', name: 'top' })).resolves.toEqual({
      sessionId: 'created',
      cwd: '/one',
    });
    expect(createSession).toHaveBeenLastCalledWith({ cwd: '/one/wt', name: 'top' }, { workspaceId: 'one' });
    await expect(scopedSessions?.create({ cwd: '/one', name: 'reserved', reservationId: 'r1' })).rejects.toThrow(
      'requires its owning parent',
    );
    await expect(scopedSessions?.create({ cwd: '/one', name: 'child', parentSessionId: 'two' })).rejects.toThrow(
      'Parent session',
    );
    await expect(scopedSessions?.create({ cwd: '/one', name: 'child', parentSessionId: 'one' })).resolves.toEqual({
      sessionId: 'created',
      cwd: '/one',
    });
    expect(createSession).toHaveBeenLastCalledWith({ cwd: '/one', name: 'child', parentSessionId: 'one' });
    expect(createSession).toHaveBeenCalledTimes(2);
    await expect(scopedSessions?.close('two')).rejects.toThrow('outside this mount');
    await expect(scopedSessions?.close('missing')).resolves.toBeUndefined();
    expect(closeSession).not.toHaveBeenCalled();
    expect((await channelHost?.requestSessionApi({ sessionId: 'two', cwd: '/two' }, {} as never))?.status).toBe(404);
    expect((await channelHost?.requestSessionApi({ sessionId: 'one', cwd: '/one' }, {} as never))?.status).toBe(200);
    expect(requestSessionApi).toHaveBeenCalledOnce();

    const seen = vi.fn();
    channelHost?.directEvents.publish('notice', 'two', 'hidden');
    channelHost?.directEvents.publish('notice', 'one', 'visible');
    channelHost?.directEvents.subscribe('notice', 'two', seen, { replayLatest: true });
    expect(seen).not.toHaveBeenCalled();
    const release = channelHost?.directEvents.subscribe('notice', 'one', seen, { replayLatest: true });
    expect(seen).toHaveBeenCalledWith('visible');
    channelHost?.directEvents.publish('notice', 'one', 'next');
    expect(seen).toHaveBeenCalledWith('next');
    release?.();

    channelHost?.publish('two', 'hidden');
    expect(channelHost?.publishToConnection?.('client', 'two', 'hidden')).toBe(false);
    expect(channelHost?.publishToConnection?.('client', 'one', 'visible')).toBe(false);
    hub.bindChannelConnection?.('client', {
      connection: () => ({ connectionId: 'client' }),
      subscribed: (id) => id === 'one',
    });
    expect(channelHost?.publishToConnection?.('client', 'one', 'visible')).toBe(true);
    expect(events).toContainEqual({
      kind: 'channel',
      frameType: 'workspace-only',
      sessionId: 'one',
      payload: 'visible',
      connectionId: 'client',
    });
    hub.receiveChannel('two', 'workspace-only', {}, 'client');
    hub.receiveChannel('one', 'workspace-only', {}, 'client');
    expect(receive).toHaveBeenCalledOnce();
    await hub.close();
  });

  it('offers prompt, steer, execution state, and release to host mounts only', async () => {
    const target = host();
    const state = { isIdle: true, hasPendingMessages: false };
    const settled = Promise.resolve();
    const submitPrompt = vi.fn(async () => ({ settled }));
    const readExecutionState = vi.fn(async () => state);
    Object.assign(target.host.runtime, { submitPrompt });
    Object.assign(target.host, { readExecutionState });
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.register({ id: 'one', workspaceId: 'w', name: 'One', cwd: '/repo', createdAt: 'now', host: target.host });
    const hosts: Parameters<PoHubChannel['start']>[0][] = [];
    for (const mount of [
      { scope: 'host' },
      { scope: 'workspace', workspaceId: 'w' },
      { scope: 'session', sessionId: 'one' },
    ] as const) {
      hub.registerChannel(
        {
          frameType: `lifecycle-${mount.scope}`,
          start(api) {
            hosts.push(api);
            return { payloadFor: () => ({}), close: vi.fn() };
          },
        },
        mount,
      );
    }
    const service = hosts[0]!.sessionService!;
    for (const scoped of hosts.slice(1)) {
      expect(scoped.sessionService?.scopes).toBeUndefined();
      expect(scoped.sessionService?.prompt).toBeUndefined();
      expect(scoped.sessionService?.steer).toBeUndefined();
      expect(scoped.sessionService?.readExecutionState).toBeUndefined();
      expect(scoped.sessionService?.release).toBeUndefined();
    }
    expect(service.scopes?.()).toEqual([{ sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One' }]);
    expect(service.abort).toBeUndefined();
    expect(service.steer).toBeTypeOf('function');
    await expect(service.readExecutionState!('one')).resolves.toEqual({ ...state, awaitingInput: false });
    const receipt = await service.prompt!('one', 'scheduled');
    expect(receipt.settled).toBe(settled);
    expect(submitPrompt).toHaveBeenCalledExactlyOnceWith('scheduled');
    await expect(service.prompt!('one', 'refused', { parentSessionId: 'foreign' })).rejects.toThrow('Only the parent');
    await expect(service.readExecutionState!('one', { parentSessionId: 'foreign' })).rejects.toThrow('Only the parent');
    await expect(service.release!('one', { parentSessionId: 'foreign' })).rejects.toThrow('Only the parent');
    await expect(service.prompt!('one', 'cancelled', { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(submitPrompt).toHaveBeenCalledOnce();
    await service.release!('one');
    expect(closeSession).toHaveBeenCalledWith('one', { keepDormant: true, reason: 'released' });
    expect(service.isLive('one')).toBe(false);
    expect(service.scopes?.()).toEqual([]);
    await expect(service.prompt!('one', 'gone')).rejects.toThrow('not live');
    await expect(service.readExecutionState!('one')).rejects.toThrow('not live');
    await expect(service.release!('one')).rejects.toThrow('not live');
    await hub.close();
  });

  it('exposes the global lifecycle facade to served package roots without widening workspace roots', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const contexts: PoApiContext[] = [];
    const plugin: PoEffectServerPlugin = scopePlugin(
      'lifecycle-probe',
      (_scope, host) => {
        contexts.push(host.context);
      },
      { level: ['host', 'workspace'] },
    );
    await hub.serveScope(undefined, [plugin]);
    await hub.serveScope({ scope: 'workspace', workspaceId: 'w', workspaceRoot: '/repo', onNotice: vi.fn() }, [plugin]);
    const [global, workspace] = contexts;
    expect(global?.sessionService?.scopes?.()).toEqual([]);
    for (const method of ['scopes', 'prompt', 'readExecutionState', 'release'] as const) {
      expect(global?.sessionService?.[method]).toBeTypeOf('function');
      expect(workspace?.sessionService?.[method]).toBeUndefined();
    }
    hub.register({ id: 'one', workspaceId: 'w', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    expect(global?.sessionService?.scopes?.()).toEqual([
      { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One' },
    ]);
    const retainedScopes = global!.sessionService!.scopes!;
    await hub.close();
    expect(() => retainedScopes()).toThrow('Host activation ended');
  });

  it('pins explicit global top-level creation to an admitted workspace without permitting scoped overrides', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', workspaceId: 'w', cwd: '/repo' }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      createSession,
    });
    hub.registerWorkspace({ id: 'w', root: '/repo', available: true });
    hub.registerWorkspace({ id: 'unavailable', root: '/gone', available: false });
    hub.register({ id: 'one', workspaceId: 'w', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    const hosts: Parameters<PoHubChannel['start']>[0][] = [];
    for (const mount of [
      { scope: 'host' },
      { scope: 'workspace', workspaceId: 'w' },
      { scope: 'session', sessionId: 'one' },
    ] as const) {
      hub.registerChannel(
        {
          frameType: `creation-${mount.scope}`,
          start(api) {
            hosts.push(api);
            return { payloadFor: () => ({}), close: vi.fn() };
          },
        },
        mount,
      );
    }
    const request = { workspaceId: 'w', cwd: '/repo', name: 'Scheduled' };
    const startedBy = { issuer: 'https://issuer.example', subject: 'person' };
    const service = hosts[0]!.sessionService!;
    // A package cannot name who started a session; only the host records it.
    await expect(service.create({ ...request, startedBy })).resolves.toEqual({
      sessionId: 'created',
      workspaceId: 'w',
      cwd: '/repo',
    });
    expect(createSession).toHaveBeenCalledExactlyOnceWith({ cwd: '/repo', name: 'Scheduled' }, { workspaceId: 'w' });
    for (const workspaceId of ['missing', 'unavailable']) {
      await expect(service.create({ ...request, workspaceId })).rejects.toThrow('workspace is unavailable');
    }
    for (const extra of [{ parentSessionId: 'one' }, { reservationId: 'reserved' }]) {
      await expect(service.create({ ...request, ...extra })).rejects.toThrow('new top-level session');
    }
    for (const scoped of hosts.slice(1)) {
      await expect(scoped.sessionService!.create(request)).rejects.toThrow('host mount');
      await expect(scoped.sessionService!.create({ ...request, parentSessionId: 'one' })).rejects.toThrow('host mount');
    }
    await expect(hub.sessionService.create({ ...request, startedBy })).resolves.toEqual({
      sessionId: 'created',
      workspaceId: 'w',
      cwd: '/repo',
    });
    expect(createSession).toHaveBeenLastCalledWith(
      { cwd: '/repo', name: 'Scheduled', startedBy },
      { workspaceId: 'w' },
    );
    for (const workspaceId of ['missing', 'unavailable']) {
      await expect(hub.sessionService.create({ ...request, workspaceId })).rejects.toThrow('workspace is unavailable');
    }
    for (const extra of [{ parentSessionId: 'one' }, { reservationId: 'reserved' }]) {
      await expect(hub.sessionService.create({ ...request, ...extra })).rejects.toThrow('new top-level session');
    }
    expect(createSession).toHaveBeenCalledTimes(2);
    await hub.close();
  });

  it('gives a host package session the recorded starter of a named same-workspace owner, never one it supplies', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', workspaceId: 'w', cwd: '/repo' }));
    const ada = { issuer: 'https://issuer.example', subject: 'ada' };
    const bob = { issuer: 'https://issuer.example', subject: 'bob' };
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      createSession,
      dormantSessions: () => [
        { sessionId: 'asleep', name: 'Asleep', workspaceId: 'w', startedBy: bob },
        { sessionId: 'elsewhere', name: 'Elsewhere', workspaceId: 'other', startedBy: bob },
      ],
    });
    hub.registerWorkspace({ id: 'w', root: '/repo', available: true });
    hub.register({
      id: 'owner',
      workspaceId: 'w',
      name: 'Owner',
      cwd: '/repo',
      createdAt: 'now',
      startedBy: ada,
      host: host().host,
    });
    hub.register({ id: 'child', workspaceId: 'w', name: 'Child', cwd: '/repo', createdAt: 'now', host: host().host });
    const hosts: Parameters<PoHubChannel['start']>[0][] = [];
    for (const mount of [{ scope: 'host' }, { scope: 'workspace', workspaceId: 'w' }] as const)
      hub.registerChannel(
        {
          frameType: `inherit-${mount.scope}`,
          start(api) {
            hosts.push(api);
            return { payloadFor: () => ({}), close: vi.fn() };
          },
        },
        mount,
      );
    const request = { workspaceId: 'w', cwd: '/repo', name: 'Scheduled' };
    const service = hosts[0]!.sessionService!;
    const starterOf = async (startedByOf: string) => {
      await service.create({ ...request, startedByOf, startedBy: bob });
      return (createSession.mock.lastCall as unknown as [{ startedBy?: unknown }])[0].startedBy;
    };
    expect(await starterOf('owner')).toEqual(ada);
    expect(await starterOf('asleep')).toEqual(bob);
    // Unattributed as before: an owner in another workspace, an unknown one, or one with no recorded starter.
    expect(await starterOf('elsewhere')).toBeUndefined();
    expect(await starterOf('gone')).toBeUndefined();
    expect(await starterOf('child')).toBeUndefined();
    await expect(service.create({ cwd: '/repo', name: 'Scheduled', startedByOf: 'owner' })).rejects.toThrow(
      'explicit workspace placement',
    );
    await expect(hosts[1]!.sessionService!.create({ ...request, startedByOf: 'owner' })).rejects.toThrow('host mount');
    await hub.close();
  });
  it('links a host package session to its same-workspace owner for messaging only, until it closes', async () => {
    let next = 0;
    const createSession = vi.fn(async () => ({ sessionId: `placed-${++next}`, workspaceId: 'w', cwd: '/repo' }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      createSession,
      communicationPolicy: (input) => input.launched === true,
    });
    hub.registerWorkspace({ id: 'w', root: '/repo', available: true });
    hub.registerWorkspace({ id: 'other', root: '/other', available: true });
    const live = (id: string, workspaceId: string) =>
      hub.register({ id, workspaceId, name: id, cwd: '/repo', createdAt: 'now', host: host().host });
    live('owner', 'w');
    live('stranger', 'other');
    let service!: NonNullable<Parameters<PoHubChannel['start']>[0]['sessionService']>;
    hub.registerChannel({
      frameType: 'launch-link',
      start(api) {
        service = api.sessionService!;
        return { payloadFor: () => ({}), close: vi.fn() };
      },
    });
    const placed = await service.create({ workspaceId: 'w', cwd: '/repo', name: 'Event', startedByOf: 'owner' });
    const elsewhere = await service.create({ workspaceId: 'w', cwd: '/repo', name: 'Event', startedByOf: 'stranger' });
    live(placed.sessionId, 'w');
    live(elsewhere.sessionId, 'w');
    expect(hub.sessionService.canCommunicate!('owner', placed.sessionId)).toBe(true);
    expect(hub.sessionService.canCommunicate!(placed.sessionId, 'owner')).toBe(true);
    // An owner in another workspace is no owner here, so it gets no link.
    expect(hub.sessionService.canCommunicate!('stranger', elsewhere.sessionId)).toBe(false);
    // Messaging only: the owner is not the parent, so it cannot drive the session.
    await expect(hub.sessionService.prompt!(placed.sessionId, 'go', { parentSessionId: 'owner' })).rejects.toThrow(
      'Only the parent session',
    );
    await hub.closeSession(placed.sessionId);
    live(placed.sessionId, 'w');
    expect(hub.sessionService.canCommunicate!('owner', placed.sessionId)).toBe(false);
    await hub.close();
  });
  it('resolves mentions once per session across the live and saved directories', async () => {
    const target = { sessionId: 'abcdef-1', name: 'Vuong Agiflow LinkedIn', workspaceId: 'w' };
    const saved = [target, target, { ...target, sessionId: 'other', name: 'Old title' }];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      communicationPolicy: (input) => input.mentioned === true,
      dormantSessions: () => saved,
    });
    hub.registerWorkspace({ id: 'w', root: '/repo' });
    const live = (id: string, name: string) =>
      hub.register({ id, workspaceId: 'w', name, cwd: '/repo', createdAt: 'now', host: host().host });
    live('sender', 'Planner');
    live('other', 'New title');
    const canSend = () => hub.sessionService.canCommunicate!('sender', target.sessionId);
    const mention = '@session:vuong-agiflow-linkedin';
    hub.grantMentionedSessions!('sender', mention, () => false);
    expect(canSend()).toBe(false);
    hub.grantMentionedSessions!('sender', mention + ' @session:old-title');
    expect(canSend()).toBe(true);
    expect(hub.sessionService.canCommunicate!('sender', 'other')).toBe(false);
    hub.sessionService.mentions!.expire('sender');
    expect(canSend()).toBe(false);
    live(target.sessionId, target.name);
    hub.grantMentionedSessions!('sender', mention);
    expect(canSend()).toBe(true);
    hub.sessionService.mentions!.expire('sender');
    saved.push({ ...target, sessionId: '123456-2' });
    hub.grantMentionedSessions!('sender', mention);
    expect(canSend()).toBe(false);
    hub.grantMentionedSessions!('sender', mention + '-abcdef');
    expect(canSend()).toBe(true);
    await hub.close();
  });
  it('links a mentioned session until the mentioning session compacts, then only on restore', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      communicationPolicy: (input) => input.mentioned === true,
      dormantSessions: () => [{ sessionId: 'asleep', name: 'Asleep', workspaceId: 'w' }],
    });
    const saved: unknown[] = [];
    const source = host();
    const runtime = source.host.runtime as unknown as Record<string, unknown>;
    runtime.updateSessionMetadata = vi.fn(async (patch: { mentions?: unknown }) => {
      saved.push(patch.mentions);
    });
    const live = (id: string, name: string, session = host()) =>
      hub.register({ id, workspaceId: 'w', name, cwd: '/repo', createdAt: 'now', host: session.host });
    live('a', 'Planner', source);
    live('b', 'Jira Board');
    live('c', 'Other');
    const ids = () => {
      const { active, expired } = hub.sessionService.mentions!.list('a');
      return { active: active.map((entry) => entry.sessionId), expired: expired.map((entry) => entry.sessionId) };
    };

    hub.grantMentionedSessions!('a', 'see @session:jira-board and @session:c', (target) => target !== 'c');
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(true);
    expect(hub.sessionService.canCommunicate!('b', 'a')).toBe(true);
    // The sender may not act in `c`, so naming it grants nothing.
    expect(hub.sessionService.canCommunicate!('a', 'c')).toBe(false);
    expect(ids()).toEqual({ active: ['b'], expired: [] });
    await vi.waitFor(() => expect(saved.at(-1)).toEqual({ active: ['b'], expired: [] }));

    hub.sessionService.mentions!.expire('a');
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(false);
    expect(ids()).toEqual({ active: [], expired: ['b'] });
    expect(hub.sessionService.mentions!.restore('a', 'c')).toBe(false);
    expect(hub.sessionService.mentions!.restore('a', 'b')).toBe(true);
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(true);

    // A stopped session is listed but never woken; a removed one is forgotten.
    hub.grantMentionedSessions!('a', '@session:asleep');
    expect(hub.sessionService.mentions!.list('a').active).toContainEqual({
      sessionId: 'asleep',
      name: 'Asleep',
      workspaceId: 'w',
      live: false,
    });
    await hub.closeSession('b');
    expect(ids()).toEqual({ active: ['asleep'], expired: [] });
    await hub.close();
  });
  it('preserves workspace metadata when serving its scope', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({
      id: 'sibling',
      root: '/repo',
      name: 'Review',
      instructions: 'Review carefully.',
      available: false,
    });
    await hub.serveScope({ scope: 'workspace', workspaceId: 'sibling', workspaceRoot: '/repo', onNotice: vi.fn() });
    expect(hub.workspaces()).toEqual([
      { id: 'sibling', root: '/repo', name: 'Review', instructions: 'Review carefully.', available: true },
    ]);
    await hub.close();
  });

  it('offers dormant sessions, revival, and workspace admission to global channels only', async () => {
    const dormant = [{ sessionId: 'voice', name: 'Voice', workspaceId: 'w' }];
    const reviveSession = vi.fn(async () => undefined);
    const admitWorkspace = vi.fn(async () => ({ id: 'w', root: '/voice' }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      dormantSessions: () => dormant,
      reviveSession,
      admitWorkspace,
    });
    const hosts: Parameters<PoHubChannel['start']>[0][] = [];
    const channel = (frameType: string): PoHubChannel => ({
      frameType,
      receive: vi.fn(),
      start(api) {
        hosts.push(api);
        return { payloadFor: () => ({}), close: vi.fn() };
      },
    });
    hub.registerChannel(channel('global-only'), { scope: 'host' });
    hub.registerChannel(channel('workspace-only'), { scope: 'workspace', workspaceId: 'w' });
    const [global, workspace] = hosts;
    expect(global?.sessionService?.dormant?.()).toEqual(dormant);
    await global?.sessionService?.revive?.('voice');
    expect(reviveSession).toHaveBeenCalledWith('voice');
    await global?.sessionService?.revive?.('voice', { automatic: true });
    expect(reviveSession).toHaveBeenCalledWith('voice', { automatic: true });
    await expect(global?.admitWorkspace?.({ name: 'Voice' })).resolves.toEqual({ id: 'w', root: '/voice' });
    hub.registerWorkspace({ id: 'w', root: '/voice', available: true });
    expect(global?.workspaces?.()).toEqual([{ id: 'w', root: '/voice', available: true }]);
    expect(workspace?.sessionService?.dormant).toBeUndefined();
    expect(workspace?.sessionService?.revive).toBeUndefined();
    expect(workspace?.admitWorkspace).toBeUndefined();
    expect(workspace?.workspaces).toBeUndefined();
    await hub.close();
  });
  it('lets a session-scoped channel close its direct child but not a foreign session', async () => {
    const parent = host();
    const child = host();
    const foreign = host();
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      communicationPolicy: ({ source, target }) =>
        source.parentSessionId === target.id || target.parentSessionId === source.id,
    });
    hub.register({ id: 'parent', name: 'Parent', cwd: '/repo', createdAt: 'now', host: parent.host });
    hub.register({
      id: 'child',
      name: 'Child',
      cwd: '/repo/worktree',
      createdAt: 'now',
      parentSessionId: 'parent',
      host: child.host,
    });
    hub.register({
      id: 'foreign',
      name: 'Foreign',
      cwd: '/repo/other',
      createdAt: 'now',
      parentSessionId: 'another-parent',
      host: foreign.host,
    });
    let channelHost: Parameters<PoHubChannel['start']>[0] | undefined;
    hub.registerChannel(
      {
        frameType: 'session-only',
        start(api) {
          channelHost = api;
          return { payloadFor: () => undefined, close: vi.fn() };
        },
      },
      { scope: 'session', sessionId: 'parent' },
    );

    expect(hub.sessionService.canCommunicate?.('parent', 'child')).toBe(true);
    expect(hub.sessionService.canCommunicate?.('child', 'parent')).toBe(true);
    expect(hub.sessionService.canCommunicate?.('parent', 'foreign')).toBe(false);
    expect(channelHost!.sessionService!.canCommunicate?.('parent', 'child')).toBe(true);
    expect(channelHost!.sessionService!.canCommunicate?.('child', 'parent')).toBe(false);

    const parentCommunication = hub.sessionService.bindCommunication!('parent');
    const childCommunication = hub.sessionService.bindCommunication!('child');
    const foreignCommunication = hub.sessionService.bindCommunication!('foreign');
    const received = vi.fn();
    childCommunication.subscribe('authenticated', received);
    parentCommunication.onPeerReady(() => undefined);
    childCommunication.onPeerReady(() => undefined);
    foreignCommunication.onPeerReady(() => undefined);

    const lateParentReady = vi.fn();
    const lateChildReady = vi.fn();
    parentCommunication.onPeerReady(lateParentReady);
    childCommunication.onPeerReady(lateChildReady);
    expect(lateParentReady.mock.calls).toEqual([['child']]);
    expect(lateChildReady.mock.calls).toEqual([['parent']]);
    expect(parentCommunication.describePeer?.('child')).toMatchObject({ sessionId: 'child' });
    expect(childCommunication.describePeer?.('parent')).toMatchObject({ sessionId: 'parent' });
    expect(parentCommunication.publish('child', 'authenticated', { value: 1 })).toBe(true);
    expect(received).toHaveBeenCalledWith('parent', { value: 1 });
    expect(foreignCommunication.publish('child', 'authenticated', { value: 2 })).toBe(false);
    hub.directEvents.publish('authenticated', 'child', { sourceSessionId: 'parent', value: 3 });
    expect(received).toHaveBeenCalledTimes(1);

    await expect(channelHost!.sessionService!.close('child')).resolves.toBeUndefined();
    expect(closeSession).toHaveBeenCalledWith('child');
    await expect(channelHost!.sessionService!.close('foreign')).rejects.toThrow('outside this mount');
    await hub.close();
  });

  it('denies all cross-session communication without a host policy', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.register({
      id: 'parent',
      name: 'Parent',
      cwd: '/repo',
      createdAt: 'now',
      groups: ['review'],
      host: host().host,
    });
    hub.register({
      id: 'child',
      parentSessionId: 'parent',
      name: 'Child',
      cwd: '/repo',
      createdAt: 'now',
      groups: ['review'],
      host: host().host,
    });
    expect(hub.sessionService.canCommunicate!('parent', 'child')).toBe(false);
    await hub.close();
  });

  it('passes live host facts to the injected policy without granting lifecycle access', async () => {
    const policy = vi.fn(() => true);
    const closeSession = vi.fn();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      communicationPolicy: policy,
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.register({ id: 'two', name: 'Two', cwd: '/repo', createdAt: 'now', host: host().host });
    expect(hub.sessionService.canCommunicate!('one', 'two')).toBe(true);
    expect(policy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ id: 'one' }),
        target: expect.objectContaining({ id: 'two' }),
        filesOverlap: false,
      }),
    );
    expect(hub.sessionService.canCommunicate!('one', 'missing')).toBe(false);
    expect(hub.sessionService.canCommunicate!('one', 'one')).toBe(false);
    expect(closeSession).not.toHaveBeenCalled();
    await hub.close();
  });
  it('refuses a coordinator provenance from a channel host create', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', workspaceId: 'w', cwd: '/repo' }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      createSession,
    });
    hub.registerWorkspace({ id: 'w', root: '/repo', available: true });
    const hosts: Parameters<PoHubChannel['start']>[0][] = [];
    for (const mount of [{ scope: 'host' }, { scope: 'workspace', workspaceId: 'w' }] as const)
      hub.registerChannel(
        {
          frameType: `coordinator-${mount.scope}`,
          start(api) {
            hosts.push(api);
            return { payloadFor: () => ({}), close: vi.fn() };
          },
        },
        mount,
      );
    for (const api of hosts)
      await expect(
        api.sessionService!.create({
          workspaceId: 'w',
          cwd: '/repo',
          name: 'Fake',
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
        }),
      ).rejects.toThrow('reserved for the host');
    expect(createSession).not.toHaveBeenCalled();
    await hub.close();
  });
  it('routes worktree provisioners to the narrowest channel mount', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: host().host });
    hub.register({ id: 'two', workspaceId: 'two', name: 'Two', cwd: '/two', createdAt: 'now', host: host().host });
    const global = vi.fn(async () => ({ sessionId: 'host', cwd: '/global' }));
    const workspace = vi.fn(async () => ({ sessionId: 'workspace', cwd: '/workspace' }));
    const session = vi.fn(async () => ({ sessionId: 'session', cwd: '/session' }));
    const channel = (provisioner: typeof global): PoHubChannel => ({
      frameType: 'git_worktrees',
      start(api) {
        const unregister = api.sessionService?.registerReservedWorktreeProvisioner?.(provisioner);
        return { payloadFor: () => undefined, close: () => unregister?.() };
      },
    });

    hub.registerChannel(channel(global));
    const releaseWorkspace = hub.registerChannel(channel(workspace), { scope: 'workspace', workspaceId: 'one' });
    const releaseSession = hub.registerChannel(channel(session), { scope: 'session', sessionId: 'one' });

    await expect(
      hub.sessionService.provisionReservedWorktree!({ reservationId: 'child', parentSessionId: 'one' }),
    ).resolves.toEqual({
      sessionId: 'session',
      cwd: '/session',
    });
    releaseSession();
    await expect(
      hub.sessionService.provisionReservedWorktree!({ reservationId: 'child', parentSessionId: 'one' }),
    ).resolves.toEqual({
      sessionId: 'workspace',
      cwd: '/workspace',
    });
    await expect(
      hub.sessionService.provisionReservedWorktree!({ reservationId: 'child', parentSessionId: 'two' }),
    ).resolves.toEqual({
      sessionId: 'host',
      cwd: '/global',
    });
    releaseWorkspace();
    await expect(
      hub.sessionService.provisionReservedWorktree!({ reservationId: 'child', parentSessionId: 'one' }),
    ).resolves.toEqual({
      sessionId: 'host',
      cwd: '/global',
    });

    await hub.close();
  });

  it('announces ready communication endpoints after their sessions register', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      communicationPolicy: () => true,
    });
    const parentCommunication = hub.sessionService.bindCommunication!('parent');
    const childCommunication = hub.sessionService.bindCommunication!('child');
    const parentReady = vi.fn();
    const childReady = vi.fn();
    parentCommunication.onPeerReady(parentReady);
    childCommunication.onPeerReady(childReady);

    hub.register({ id: 'parent', name: 'Parent', cwd: '/repo', createdAt: 'now', host: host().host });
    expect(parentReady).not.toHaveBeenCalled();
    hub.register({
      id: 'child',
      name: 'Child',
      cwd: '/repo/child',
      createdAt: 'now',
      parentSessionId: 'parent',
      host: host().host,
    });

    expect(parentReady).toHaveBeenCalledWith('child');
    expect(childReady).toHaveBeenCalledWith('parent');
    await hub.close();
  });

  it('does not reuse a session id while its shutdown is pending', async () => {
    const session = host();
    let resolveShutdown: (() => void) | undefined;
    let first = true;
    const closeSession = vi.fn(() => {
      if (!first) return Promise.resolve();
      first = false;
      return new Promise<void>((resolve) => {
        resolveShutdown = resolve;
      });
    });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });

    const closing = hub.closeSession('one');
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith('one'));
    expect(() =>
      hub.register({ id: 'one', name: 'Replacement', cwd: '/repo', createdAt: 'now', host: host().host }),
    ).toThrow('still shutting down');

    resolveShutdown!();
    await closing;
    hub.register({ id: 'one', name: 'Replacement', cwd: '/repo', createdAt: 'now', host: host().host });
    await hub.close();
  });

  it('waits for a shutdown already in flight when the hub closes', async () => {
    const session = host();
    let resolveShutdown: (() => void) | undefined;
    const closeSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveShutdown = resolve;
        }),
    );
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });

    const closing = hub.closeSession('one');
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith('one'));
    let settled = false;
    const hubClosing = hub.close().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveShutdown!();
    await closing;
    await hubClosing;
  });

  it('waits for an in-flight shutdown before a scoped retry resolves', async () => {
    const session = host();
    let resolveShutdown: (() => void) | undefined;
    const closeSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveShutdown = resolve;
        }),
    );
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.register({ id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: session.host });
    let channelHost: Parameters<PoHubChannel['start']>[0] | undefined;
    hub.registerChannel(
      {
        frameType: 'workspace-only',
        start(api) {
          channelHost = api;
          return { payloadFor: () => undefined, close: vi.fn() };
        },
      },
      { scope: 'workspace', workspaceId: 'one' },
    );

    session.exit();
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith('one'));
    let settled = false;
    const retry = channelHost!.sessionService!.close('one').then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveShutdown!();
    await retry;
    expect(settled).toBe(true);
    await hub.close();
  });

  it('keeps a failed shutdown failure for scoped retries', async () => {
    const session = host();
    const closeSession = vi.fn(async () => {
      throw new Error('cleanup unavailable');
    });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.register({ id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: session.host });
    let channelHost: Parameters<PoHubChannel['start']>[0] | undefined;
    hub.registerChannel(
      {
        frameType: 'workspace-only',
        start(api) {
          channelHost = api;
          return { payloadFor: () => undefined, close: vi.fn() };
        },
      },
      { scope: 'workspace', workspaceId: 'one' },
    );

    session.exit();
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith('one'));
    await expect(channelHost!.sessionService!.close('one')).rejects.toThrow('did not clean up');
    await expect(channelHost!.sessionService!.close('one')).rejects.toThrow('did not clean up');
    let foreignHost: Parameters<PoHubChannel['start']>[0] | undefined;
    hub.registerChannel(
      {
        frameType: 'foreign-shutdown',
        start(api) {
          foreignHost = api;
          return { payloadFor: () => undefined, close: vi.fn() };
        },
      },
      { scope: 'workspace', workspaceId: 'foreign' },
    );
    await expect(foreignHost!.sessionService!.close('one')).rejects.toThrow('outside this mount');
    expect(closeSession).toHaveBeenCalledOnce();
    await hub.close();
  });

  it.each(['success', 'failure', 'hang', 'stale'])(
    'fences a timed out shutdown until original cleanup: %s',
    async (outcome) => {
      let finish!: () => void;
      let fail!: (error: Error) => void;
      const cleanup = new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      const closeSession = vi.fn().mockResolvedValue(undefined).mockReturnValueOnce(cleanup);
      const create = vi.fn(async () => host().host);
      const onNotice = vi.fn();
      const hub = createHeadlessHub({
        onNotice,
        platform: createNodePlatform(),
        manager: { create, closeSession } as never,
        waitForSessionShutdown: async (_id, operation) => {
          await Promise.resolve();
          if (closeSession.mock.calls.length === 1) throw new Error('deadline');
          await operation;
        },
      });
      const session = { id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now' };
      hub.register({ ...session, host: host().host });
      const wake = () => hub.create({ sessionId: 'one', sessionName: 'One', cwd: '/one', resume: true } as never);
      const first = hub.closeSession('one', { keepDormant: true });
      const second = hub.closeSession('one');
      await Promise.all([
        expect(first).rejects.toThrow('deadline'),
        expect(second).rejects.toThrow('deadline'),
        expect(wake()).rejects.toThrow('still shutting down'),
      ]);
      const failed = hub.lifecycle.snapshot('one');
      expect(failed?.reason).toBe('stop_failed');
      await expect(wake()).rejects.toThrow('did not clean up');
      await expect(hub.closeSession('one')).rejects.toThrow('did not clean up');
      expect(create).not.toHaveBeenCalled();
      expect(closeSession).toHaveBeenCalledOnce();
      hub.notifySessionRemoved('one');
      expect(hub.lifecycle.snapshot('one')).toBe(failed);
      if (outcome === 'stale') {
        // Simulate a superseding lifecycle generation independently of ordinary removal.
        hub.lifecycle.transition('one', failed!.attemptId, 'removed');
        hub.register({ ...session, host: host().host });
      }
      if (outcome === 'failure') fail(new Error('late failure'));
      else if (outcome !== 'hang') finish();
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (outcome === 'failure')
        expect(onNotice).toHaveBeenCalledExactlyOnceWith(
          "Session 'one' cleanup failed after shutdown deadline: late failure",
        );
      else expect(onNotice).not.toHaveBeenCalled();
      if (outcome === 'success') {
        expect(hub.lifecycle.snapshot('one')?.state).toBe('dormant');
        await wake();
        expect(create).toHaveBeenCalledOnce();
        expect(hub.lifecycle.snapshot('one')?.state).toBe('ready');
      } else if (outcome === 'stale') {
        expect(hub.lifecycle.snapshot('one')?.state).toBe('ready');
      } else {
        expect(hub.lifecycle.snapshot('one')).toBe(failed);
        await expect(wake()).rejects.toThrow('did not clean up');
      }
      expect(closeSession).toHaveBeenCalledOnce();
      await hub.close();
    },
  );

  it('blocks reopening and deletion after shutdown failed', async () => {
    const closeSession = vi.fn(async (): Promise<void> => {
      throw new Error('cleanup unavailable');
    });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    const first = host();
    hub.register({ id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: first.host });
    await expect(hub.closeSession('one')).rejects.toThrow('cleanup unavailable');

    hub.notifyDormantChanged('one');
    expect(hub.lifecycle.snapshot('one')?.reason).toBe('stop_failed');
    await expect(hub.closeSession('one', { keepDormant: true })).rejects.toThrow('did not clean up');
    expect(() =>
      hub.register({ id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: host().host }),
    ).toThrow('did not clean up');
    expect(closeSession).toHaveBeenCalledOnce();
    await hub.close();
  });

  // A reopened session with a whole history used to read as "fresh session, nothing sent yet".
  it('shows a reopened session as prompted, from its write-time settled snapshot', async () => {
    const reopened = host().host;
    const settled = {
      id: 7,
      kind: 'po.agent-settled',
      data: { runId: 'run', timestamp: Date.parse('2026-09-26T10:00:00.000Z'), tools: 0 },
    };
    const create = vi.fn(async () => ({
      ...reopened,
      runtime: {
        ...reopened.runtime,
        // Reading the whole journal on open exhausted the server heap; only a bounded scan is allowed.
        readEntries: async () => {
          throw new Error('Unbounded history read.');
        },
        scanEntries: async () => {
          throw new Error('History scans are not summary snapshots.');
        },
        customSnapshot: async () => ({
          available: true,
          entry: { type: 'custom', customType: 'po.agent-settled', data: settled.data },
        }),
        readResumeStatistics: async () => undefined,
      },
    }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create, closeSession: vi.fn(async () => undefined) } as never,
    });

    await hub.create({ sessionId: 'old', workspaceId: 'ws', sessionName: 'Old', cwd: '/repo' } as never);

    expect(hub.session('old')).toMatchObject({ everPrompted: true, lastSettledAt: '2026-09-26T10:00:00.000Z' });
    await hub.close();
  });

  it.each([
    { label: 'missing legacy coverage', statistics: undefined, expected: false },
    { label: 'incomplete legacy coverage', statistics: { complete: false, messageCount: 0 }, expected: false },
    { label: 'genuine covered empty session', statistics: { complete: true, messageCount: 0 }, expected: false },
    {
      label: 'known history without a settled marker',
      statistics: { complete: true, messageCount: 3 },
      expected: true,
    },
    { label: 'known work in incomplete coverage', statistics: { complete: false, messageCount: 1 }, expected: true },
  ])('distinguishes $label without reading history', async ({ statistics, expected }) => {
    const session = host();
    const scanEntries = vi.fn(() => {
      throw new Error('No history reconstruction.');
    });
    Object.assign(session.host.runtime, {
      customSnapshot: vi.fn(async () => ({ available: statistics?.complete === true })),
      readResumeStatistics: vi.fn(async () => statistics),
      scanEntries,
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create: async () => session.host, closeSession: vi.fn(async () => undefined) } as never,
    });
    await hub.create({ sessionId: 'one', sessionName: 'One', cwd: '/repo' } as never);
    expect(hub.session('one')?.everPrompted).toBe(expected);
    expect(hub.session('one')?.lastSettledAt).toBeUndefined();
    session.emitFrame({ type: 'session_info_changed', name: 'Renamed' });
    expect(hub.session('one')?.everPrompted).toBe(expected);
    session.emitFrame({ type: 'extension_ui_request', method: 'select' });
    expect(hub.session('one')?.everPrompted).toBe(expected);
    session.emitFrame({ type: 'agent_start' });
    expect(hub.session('one')?.everPrompted).toBe(true);
    expect(scanEntries).not.toHaveBeenCalled();
    await hub.close();
  });

  it('keeps unproven history false until a settled run proves prior work', async () => {
    const session = host();
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    expect(hub.session('one')?.everPrompted).toBe(false);
    session.emitFrame({ type: 'message_end' });
    expect(hub.session('one')?.everPrompted).toBe(false);
    session.emitFrame({ type: 'agent_settled' });
    expect(hub.session('one')).toMatchObject({ everPrompted: true, lastSettledAt: expect.any(String) });
    await hub.close();
  });

  it.each([true, false])('reports unreadable history and preserves the statistics fallback (%s)', async (readable) => {
    const session = host();
    const onNotice = vi.fn();
    Object.assign(session.host.runtime, {
      customSnapshot: async () => {
        throw new Error('Unreadable snapshot');
      },
      readResumeStatistics: async () => {
        if (!readable) throw new Error('Unreadable statistics');
        return { complete: true, messageCount: 1 };
      },
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create: async () => session.host, closeSession: vi.fn() } as never,
      onNotice,
    });
    await hub.create({ sessionId: 'one', sessionName: 'One', cwd: '/repo' } as never);
    expect(hub.session('one')?.everPrompted).toBe(readable);
    expect(hub.session('one')?.lastSettledAt).toBeUndefined();
    expect(onNotice).toHaveBeenCalledWith('Session settled marker could not be read: Error: Unreadable snapshot');
    if (!readable) {
      expect(onNotice).toHaveBeenCalledWith(
        'Session resume statistics could not be read: Error: Unreadable statistics',
      );
    }
    await hub.close();
  });

  it('refuses a duplicate create before building a host', async () => {
    const create = vi.fn(async () => host().host);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create, closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'one', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: host().host });

    await expect(
      hub.create({ sessionId: 'one', workspaceId: 'one', sessionName: 'One', cwd: '/one' } as never),
    ).rejects.toThrow("Session 'one' is already registered.");
    expect(create).not.toHaveBeenCalled();
    await hub.close();
  });

  it.each([false, true])('rolls back partial registration even if channel cleanup fails (%s)', async (failStop) => {
    const closeSession = vi.fn(async () => undefined);
    const stopPresentation = vi.fn();
    const create = vi.fn(async () => ({ ...host().host, onPresentationFrame: () => stopPresentation }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create, closeSession } as never,
    });
    const startupFailure = new Error('channel startup failed');
    const sessionAdded = vi.fn((): void => {
      throw startupFailure;
    });
    hub.registerChannel({
      frameType: 'updates',
      start: () => ({
        payloadFor: () => undefined,
        sessionAdded,
        sessionRemoved: () => {
          if (failStop) throw new Error('channel stop failed');
        },
        close: () => undefined,
      }),
    });
    const options = { sessionId: 'retry', sessionName: 'Retry', cwd: '/repo' } as never;

    if (failStop) {
      await expect(hub.create(options)).rejects.toMatchObject({
        name: 'AggregateError',
        errors: [
          expect.objectContaining({ message: 'channel startup failed' }),
          expect.objectContaining({ message: 'channel stop failed' }),
        ],
      });
    } else await expect(hub.create(options)).rejects.toBe(startupFailure);
    expect(closeSession).toHaveBeenCalledWith('retry');
    expect(stopPresentation).toHaveBeenCalledBefore(closeSession);
    expect(hub.session('retry')).toBeUndefined();
    expect(hub.runtime('retry')).toBeUndefined();
    expect(hub.snapshot()).toEqual([]);
    expect(stopPresentation).toHaveBeenCalledOnce();
    sessionAdded.mockImplementation(() => undefined);
    await expect(hub.create(options)).resolves.toMatchObject({ id: 'retry' });
    await hub.close();
  });

  it.each(['resume', 'recorded', 'new'] as const)('rolls back failed group reconciliation (%s)', async (kind) => {
    const saved = [{ sessionId: 'retry', name: 'Retry', workspaceId: 'one' }];
    let recorded = kind === 'recorded';
    const setGroups = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('group failure'));
    const create = vi.fn(async () => {
      recorded = true;
      const created = host().host;
      created.runtime = { ...created.runtime, setGroups } as never;
      return created;
    });
    const closeSession = vi.fn(async (_id: string, options?: { keepDormant?: boolean }) => {
      if (!options?.keepDormant) recorded = false;
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { create, closeSession } as never,
      dormantSessions: () => (recorded ? saved : []),
    });
    const options = {
      sessionId: 'retry',
      workspaceId: 'one',
      sessionName: 'Retry',
      cwd: '/one',
      resume: kind === 'resume',
      reconcileGroups: ['ops'],
    } as never;
    await expect(hub.create(options)).rejects.toThrow('group failure');
    expect(recorded).toBe(kind !== 'new');
    expect(hub.session('retry')).toBeUndefined();
    await expect(hub.create(options)).resolves.toMatchObject({ id: 'retry', groups: ['ops'] });
    await hub.close();
  });

  it.each([false, true])('aborts and joins a late host on hub close (resume: %s)', async (resume) => {
    let enter!: (signal: AbortSignal) => void;
    let finishBuilding!: (session: ReturnType<typeof host>['host']) => void;
    const entered = new Promise<AbortSignal>((resolve) => {
      enter = resolve;
    });
    const built = new Promise<ReturnType<typeof host>['host']>((resolve) => {
      finishBuilding = resolve;
    });
    const closeSession = vi.fn(async () => undefined);
    const create = vi.fn(async (options: { startupSignal: AbortSignal }) => {
      enter(options.startupSignal);
      return built;
    });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { create, closeSession } as never });
    const options = { sessionId: 'late', workspaceId: 'one', sessionName: 'Late', cwd: '/one', resume } as never;
    const pending = hub.create(options);
    const signal = await entered;
    await expect(hub.create(options)).rejects.toThrow('already opening');
    const stopping = hub.close();
    expect(signal.aborted).toBe(true);
    expect(hub.lifecycle.snapshot('late')?.state).toBe('stopping');
    finishBuilding(host().host);
    await expect(pending).rejects.toThrow('The headless hub is closed.');
    await stopping;
    if (resume) expect(closeSession).toHaveBeenCalledExactlyOnceWith('late', { keepDormant: true });
    else expect(closeSession).toHaveBeenCalledExactlyOnceWith('late');
    expect(hub.session('late')).toBeUndefined();
  });

  it('preserves the recovery deadline when the manager rejects with a generic abort', async () => {
    const deadline = new AbortController();
    const timeout = Object.assign(new Error('Recovery expired'), { lifecycleReason: 'recovery_timeout' });
    const create = vi.fn(async () => {
      deadline.abort(timeout);
      throw new DOMException('Aborted', 'AbortError');
    });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { create } as never });
    const options = {
      sessionId: 'expired',
      sessionName: 'Expired',
      cwd: '/repo',
      resume: true,
      startupSignal: deadline.signal,
    } as never;
    await expect(hub.create(options)).rejects.toBe(timeout);
    expect(hub.lifecycle.snapshot('expired')).toMatchObject({ state: 'failed', reason: 'recovery_timeout' });
    await hub.close();
  });

  it('does not reopen a cancelled startup whose late host could not be cleaned up', async () => {
    let finishBuilding!: (session: HeadlessSessionHost) => void;
    const create = vi.fn(
      () =>
        new Promise<HeadlessSessionHost>((resolve) => {
          finishBuilding = resolve;
        }),
    );
    const closeSession = vi.fn(async () => {
      throw new Error('cleanup failed');
    });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { create, closeSession } as never });
    const options = { sessionId: 'unsafe', sessionName: 'Unsafe', cwd: '/repo' } as never;
    const starting = hub.create(options);
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const stopping = hub.closeSession('unsafe');
    finishBuilding(host().host);
    await Promise.all([
      expect(starting).rejects.toThrow('startup and cleanup failed'),
      expect(stopping).rejects.toThrow('startup and cleanup failed'),
    ]);
    expect(hub.lifecycle.snapshot('unsafe')).toMatchObject({ state: 'failed', reason: 'startup_cleanup_failed' });
    await expect(hub.create(options)).rejects.toThrow('did not clean up');
    expect(create).toHaveBeenCalledOnce();
    await hub.close();
  });
  it('still tears down live hosts when a channel throws on shutdown', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.registerChannel({
      frameType: 'test',
      start: () => ({
        payloadFor: () => undefined,
        close: () => {
          throw new Error('channel close');
        },
      }),
    });
    const siblingClose = vi.fn();
    hub.registerChannel({ frameType: 'sibling', start: () => ({ payloadFor: () => undefined, close: siblingClose }) });
    hub.register({ id: 'own', cwd: '/repo', name: 'Own', createdAt: 'now', host: host().host });
    const closing = hub.close();
    expect(hub.close()).toBe(closing);
    await expect(closing).rejects.toThrow('Mount shutdown failed');
    await expect(hub.close()).rejects.toThrow('Mount shutdown failed');
    expect(siblingClose).toHaveBeenCalledOnce();
    expect(closeSession).toHaveBeenCalledExactlyOnceWith('own');
    expect(hub.lifecycle.snapshot('own')).toBeUndefined();
  });

  it('aborts reservations that have not reached hub.create and seals admissions on shutdown', async () => {
    const create = vi.fn();
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { create } as never });
    const attempt = hub.lifecycle.begin('reserved', 'boot');
    const closed = hub.close();
    expect(attempt.signal.aborted).toBe(true);
    expect(() => hub.lifecycle.begin('other', 'create')).toThrow('closed');
    await expect(hub.create({ sessionId: 'reserved' } as never, attempt)).rejects.toThrow('closed');
    await closed;
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['release', 'remove'] as const)('scopes a startup gate to its own session (%s)', async (action) => {
    const parent = await PoServerScope.open('host');
    const scope = await PoServerScope.open('session', parent);
    const sibling = await PoServerScope.open('session', parent);
    let release!: () => void;
    let enter!: (signal: AbortSignal) => void;
    const entered = new Promise<AbortSignal>((resolve) => {
      enter = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observed = vi.fn();
    const create = vi.fn(async (options: HeadlessSessionHostOptions) => {
      await options.bindSessionLifecycle?.(scope);
      const view = scope.resolve(PO_SESSION_LIFECYCLE_CONTRACT);
      expect(view?.snapshot()?.sessionId).toBe('own');
      view?.subscribe(observed);
      view?.registerGate('test/hold', (signal) => {
        enter(signal);
        return barrier;
      });
      expect(sibling.resolve(PO_SESSION_LIFECYCLE_CONTRACT)).toBeUndefined();
      await options.admitStartup?.();
      return host().host;
    });
    const closeSession = vi.fn(async () => scope.dispose());
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { create, closeSession } as never });
    const start = hub.create({ sessionId: 'own', cwd: '/repo', sessionName: 'Own' } as never);
    try {
      const signal = await entered;
      expect(hub.lifecycle.snapshot('own')?.state).toBe('waiting_plugin');
      expect(hub.session('own')).toBeUndefined();
      if (action === 'release') {
        release();
        await expect(start).resolves.toMatchObject({ id: 'own' });
        expect(observed).toHaveBeenCalledWith(expect.objectContaining({ state: 'ready' }), 'waiting_plugin');
      } else {
        await Promise.all([hub.closeSession('own'), expect(start).rejects.toMatchObject({ name: 'AbortError' })]);
        expect(signal.aborted).toBe(true);
        release();
        expect(hub.lifecycle.snapshot('own')).toBeUndefined();
        expect(hub.session('own')).toBeUndefined();
      }
    } finally {
      release();
      await hub.close();
      await parent.dispose();
    }
  });
  it('publishes session summaries at state changes rather than every streamed token', () => {
    const session = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const events: string[] = [];
    hub.onEvent((event) => events.push(event.kind));
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    session.emitFrame({ type: 'agent_start' });
    for (let index = 0; index < 100; index += 1)
      session.emitFrame({ type: 'message_update', message: { role: 'assistant' } });
    session.emitFrame({ type: 'message_end', message: { role: 'assistant' } });
    session.emitFrame({ type: 'agent_settled' });

    expect(events).toEqual(['upsert', 'upsert', 'upsert', 'upsert']);
    expect(hub.snapshot()[0]?.phase).toBe('idle');
  });

  it('coalesces overlapping git reads by checkout, shell and environment and retries failures', async () => {
    const platform = createNodePlatform();
    const shell = platform.env('/repo');
    const otherShell = platform.env('/repo');
    const env = vi.spyOn(platform, 'env').mockReturnValue(shell);
    let reject!: (error: Error) => void;
    const readGitStatus = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValue({ branch: 'main', dirty: false });
    const hub = createHeadlessHub({
      platform,
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus,
    });
    const one = host();
    const two = host();
    const environment = {};
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: one.host, environment });
    hub.register({ id: 'two', name: 'Two', cwd: '/repo', createdAt: 'now', host: two.host, environment });
    one.emitFrame({ type: 'agent_settled' });
    await vi.waitFor(() => expect(readGitStatus).toHaveBeenCalledTimes(1));
    expect(readGitStatus).toHaveBeenCalledWith('/repo', shell);
    const warn = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      reject(new Error('git failed'));
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(expect.any(String), 'session one git status failed (git failed)'),
      );
    } finally {
      warn.mockRestore();
    }
    one.emitFrame({ type: 'agent_settled' });
    await vi.waitFor(() => expect(hub.session('one')?.git).toEqual({ branch: 'main', dirty: false }));
    expect(readGitStatus).toHaveBeenCalledTimes(2);

    one.emitFrame({ type: 'agent_settled' });
    hub.register({ id: 'three', name: 'Three', cwd: '/repo', createdAt: 'now', host: host().host, environment: {} });
    hub.register({ id: 'four', name: 'Four', cwd: '/other', createdAt: 'now', host: host().host, environment });
    env.mockReturnValue(otherShell);
    hub.register({ id: 'five', name: 'Five', cwd: '/repo', createdAt: 'now', host: host().host, environment });
    await vi.waitFor(() => expect(readGitStatus).toHaveBeenCalledTimes(6));
  });

  it('publishes the session git status at registration and again after a run settles', async () => {
    const session = host();
    const readGitStatus = vi
      .fn()
      .mockResolvedValueOnce({ branch: 'main', dirty: false })
      .mockResolvedValueOnce({ branch: 'feature/rail', dirty: true })
      .mockResolvedValue(undefined);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus,
    });
    const upserts: unknown[] = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert') upserts.push(event.session.git);
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });

    await vi.waitFor(() => expect(hub.session('one')?.git).toEqual({ branch: 'main', dirty: false }));
    expect(readGitStatus).toHaveBeenCalledWith('/repo', expect.anything());

    session.emitFrame({ type: 'agent_start' });
    await Promise.resolve();
    expect(readGitStatus).toHaveBeenCalledTimes(1);

    session.emitFrame({ type: 'agent_settled' });
    await vi.waitFor(() => expect(hub.session('one')?.git).toEqual({ branch: 'feature/rail', dirty: true }));

    session.emitFrame({ type: 'agent_settled' });
    await vi.waitFor(() => expect(hub.session('one')?.git).toBeUndefined());
    expect(upserts.at(-1)).toBeUndefined();
    expect(upserts).toContainEqual({ branch: 'main', dirty: false });
  });

  it('tracks the selected profile and serves its icon outside the summary', async () => {
    const session = host();
    let selectionListener: SelectionListener | undefined;
    const png = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;
    const resolveProfileIdentity = vi.fn((_root: string, profile: string) => {
      if (profile === 'ponytail') return { displayName: 'Ponytail', icon: png };
      if (profile === 'vector') return { icon: 'data:image/svg+xml;base64,PHN2Zy8+' };
      if (profile === 'plain') return {};
      throw new Error(`Unknown profile: ${profile}`);
    });
    const onNotice = vi.fn();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      resolveProfileIdentity,
      onNotice,
    });
    hub.registerWorkspace({ id: 'ws', root: '/workspace-root' });
    const upserts: unknown[] = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert') upserts.push(event.session.profile);
    });
    hub.register({
      id: 'one',
      workspaceId: 'ws',
      name: 'One',
      cwd: '/workspace-root/packages/app',
      createdAt: 'now',
      host: {
        ...session.host,
        onSelection: (listener) => {
          selectionListener = listener;
          listener(selected('ponytail'));
          return () => {
            selectionListener = undefined;
          };
        },
      },
    });

    expect(resolveProfileIdentity).toHaveBeenCalledWith('/workspace-root', 'ponytail');
    expect(hub.session('one')?.profile).toEqual({
      name: 'ponytail',
      displayName: 'Ponytail',
      iconVersion: expect.stringMatching(/^[0-9a-f]{12}$/u),
    });
    expect(upserts.at(-1)).not.toHaveProperty('icon');
    expect(hub.sessionAvatar('one')).toEqual({ mimeType: 'image/png', bytes: new TextEncoder().encode('png-bytes') });

    const published = upserts.length;
    selectionListener?.(selected('ponytail'));
    expect(upserts).toHaveLength(published);

    selectionListener?.(selected('vector'));
    expect(hub.sessionAvatar('one')).toBeUndefined();
    selectionListener?.(selected('plain'));
    expect(hub.session('one')?.profile).toEqual({ name: 'plain' });
    expect(hub.sessionAvatar('one')).toBeUndefined();

    selectionListener?.(selected('gone'));
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('profile "gone" could not be resolved'));
    expect(hub.session('one')?.profile).toEqual({ name: 'gone' });

    selectionListener?.(selected());
    expect(hub.session('one')?.profile).toBeUndefined();

    selectionListener?.(selected('ponytail'));
    await hub.closeSession('one');
    expect(selectionListener).toBeUndefined();
    expect(hub.sessionAvatar('one')).toBeUndefined();
  });

  it('publishes the session plugin compositions of its preset and republishes on a mode change', () => {
    const session = host();
    let selectionListener: SelectionListener | undefined;
    const mode = (preset: string, profile?: string) =>
      ({
        preset,
        activeLayers: [],
        domains: [],
        ...(profile ? { profile } : {}),
      }) as Parameters<SelectionListener>[0];
    const publishSessionCompositions = vi.fn((_sessionId: string, _root: string, preset: string) => {
      if (preset === 'broken') throw new Error('no config');
      return {
        webComposition: { plugins: [preset] } as never,
        nativeComposition: { plugins: [preset] } as never,
      };
    });
    const onNotice = vi.fn();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      publishSessionCompositions,
      onNotice,
    });
    hub.registerWorkspace({ id: 'ws', root: '/workspace-root' });
    const upserts: unknown[] = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert') upserts.push(event.session.webComposition);
    });
    hub.register({
      id: 'one',
      workspaceId: 'ws',
      name: 'One',
      cwd: '/workspace-root/packages/app',
      createdAt: 'now',
      webComposition: { plugins: ['every-mode'] } as never,
      host: {
        ...session.host,
        onSelection: (listener) => {
          selectionListener = listener;
          listener(mode('full'));
          return () => {
            selectionListener = undefined;
          };
        },
      },
    });

    expect(publishSessionCompositions).toHaveBeenCalledWith('one', '/workspace-root', 'full', []);
    expect(upserts).toEqual([{ plugins: ['full'] }]);

    selectionListener?.(mode('full', 'ponytail'));
    expect(publishSessionCompositions).toHaveBeenCalledTimes(1);

    // An approved layer under the same preset republishes, so its panels mount.
    selectionListener?.({ ...mode('full'), extraLayers: ['review'] });
    expect(publishSessionCompositions).toHaveBeenLastCalledWith('one', '/workspace-root', 'full', ['review']);
    expect(publishSessionCompositions).toHaveBeenCalledTimes(2);

    selectionListener?.(mode('minimal'));
    expect(upserts.at(-1)).toEqual({ plugins: ['minimal'] });
    expect(hub.session('one')?.nativeComposition).toEqual({ plugins: ['minimal'] });

    const published = upserts.length;
    selectionListener?.(mode('broken'));
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('preset "broken" could not be published'));
    expect(upserts).toHaveLength(published);
    expect(hub.session('one')?.webComposition).toEqual({ plugins: ['minimal'] });
  });
  it('republishes live session compositions in the same mode when a new build is refreshed', async () => {
    const one = host();
    const build = { web: 'w1', native: 'n1', broken: false };
    const publishSessionCompositions = vi.fn((_sessionId: string, _root: string, preset: string) => {
      if (build.broken) throw new Error('no build');
      return {
        webComposition: { plugins: [preset, build.web] } as never,
        nativeComposition: { plugins: [preset, build.native] } as never,
      };
    });
    const onNotice = vi.fn();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      publishSessionCompositions,
      onNotice,
    });
    const upserts: Array<{ id: string; web: unknown; native: unknown }> = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert')
        upserts.push({
          id: event.session.id,
          web: event.session.webComposition,
          native: event.session.nativeComposition,
        });
    });
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/root',
      createdAt: 'now',
      host: { ...one.host, onSelection: (listener) => (listener({ preset: 'full' } as never), () => undefined) },
    });
    // A mirror has no selection: it republishes through the publisher it registered with.
    const mirrorPublish = vi.fn(() => ({ webComposition: { plugins: ['mirror', build.web] } as never }));
    hub.register(
      { id: 'mirror', name: 'Mirror', cwd: '/root', createdAt: 'now', ...mirrorPublish(), host: host().host },
      mirrorPublish,
    );
    const closing = host();
    hub.register({
      id: 'closing',
      name: 'Closing',
      cwd: '/root',
      createdAt: 'now',
      host: { ...closing.host, onSelection: (listener) => (listener({ preset: 'full' } as never), () => undefined) },
    });
    await hub.closeSession('closing');
    publishSessionCompositions.mockClear();
    upserts.length = 0;

    hub.refreshSessionCompositions?.();
    expect(upserts).toEqual([]);
    expect(publishSessionCompositions).toHaveBeenCalledTimes(1);

    build.web = 'w2';
    hub.refreshSessionCompositions?.();
    expect(publishSessionCompositions).toHaveBeenCalledWith('one', '/root', 'full', []);
    expect(upserts).toEqual([
      { id: 'one', web: { plugins: ['full', 'w2'] }, native: { plugins: ['full', 'n1'] } },
      { id: 'mirror', web: { plugins: ['mirror', 'w2'] }, native: undefined },
    ]);

    upserts.length = 0;
    build.native = 'n2';
    hub.refreshSessionCompositions?.();
    expect(upserts).toEqual([{ id: 'one', web: { plugins: ['full', 'w2'] }, native: { plugins: ['full', 'n2'] } }]);

    // A later presentation frame keeps the refreshed compositions.
    one.emitFrame({ type: 'agent_start' } as DirectHarnessFrame);
    expect(hub.session('one')?.webComposition).toEqual({ plugins: ['full', 'w2'] });

    upserts.length = 0;
    build.broken = true;
    build.native = 'n3';
    hub.refreshSessionCompositions?.();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('preset "full" could not be published'));
    expect(upserts).toEqual([]);
    expect(hub.session('one')?.nativeComposition).toEqual({ plugins: ['full', 'n2'] });

    build.broken = false;
    hub.refreshSessionCompositions?.();
    expect(hub.session('one')?.nativeComposition).toEqual({ plugins: ['full', 'n3'] });
    expect(publishSessionCompositions).not.toHaveBeenCalledWith(
      'closing',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });
  it('retries a preset whose publish failed on its next selection', () => {
    let fail = true;
    const publishSessionCompositions = vi.fn((_sessionId: string, _root: string, preset: string) => {
      if (fail) throw new Error('not yet');
      return { webComposition: { plugins: [preset] } as never };
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      publishSessionCompositions,
      onNotice: vi.fn(),
    });
    let selectionListener: SelectionListener | undefined;
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/root',
      createdAt: 'now',
      host: {
        ...host().host,
        onSelection: (listener) => {
          selectionListener = listener;
          listener({ preset: 'full' } as never);
          return () => undefined;
        },
      },
    });
    expect(hub.session('one')?.webComposition).toBeUndefined();
    fail = false;
    selectionListener?.({ preset: 'full' } as never);
    expect(hub.session('one')?.webComposition).toEqual({ plugins: ['full'] });
  });
  it('reports a borrowed build only for a successful workspace mount', async () => {
    const onPackageBorrowed = vi.fn();
    const onPackageFailed = vi.fn();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      onPackageBorrowed,
      onPackageFailed,
      onNotice: vi.fn(),
    });
    const build = (fail: boolean) =>
      scopePlugin(
        'example',
        ({ level }) => {
          if (fail && level === 'workspace') throw new Error('mount failed');
        },
        { level: ['host', 'workspace'] },
      );
    const mount = { scope: 'workspace' as const, workspaceId: 'one' };
    try {
      await hub.serveScope();
      await hub.serveScope({ ...mount, workspaceRoot: '/one', onNotice: vi.fn() });
      await hub.installPackages({ scope: 'host' }, [build(true)]);
      await hub.installPackages(mount, [build(false)]);
      expect(onPackageFailed).toHaveBeenCalledTimes(1);
      expect(onPackageBorrowed).not.toHaveBeenCalled();
      await hub.installPackages({ scope: 'host' }, [build(false)]);
      await hub.installPackages(mount, [build(false)]);
      expect(onPackageBorrowed).toHaveBeenCalledWith(mount, 'example');
      expect(onPackageFailed).toHaveBeenCalledTimes(1);
    } finally {
      await hub.close();
    }
  });

  it('keeps workspace APIs alive without sessions and isolates equal package paths', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const closed: string[] = [];
    const plugin: PoEffectServerPlugin = scopePlugin(
      'example',
      (_scope, host) => {
        const server = host;
        const registration = server.registerApi({
          basePath: 'example',
          start: (apiContext) => ({
            fetch: () => Response.json({ owner: apiContext.workspaceId ?? apiContext.scope }),
            close: () => {
              closed.push(apiContext.workspaceId ?? apiContext.scope);
            },
          }),
        });
        return () => registration.dispose();
      },
      { level: ['host', 'workspace'] },
    );
    await hub.serveScope();
    await hub.installPackages({ scope: 'host' }, [plugin]);
    for (const id of ['one', 'two']) {
      await hub.serveScope({ scope: 'workspace', workspaceId: id, workspaceRoot: `/${id}`, onNotice: vi.fn() });
      await hub.installPackages({ scope: 'workspace', workspaceId: id }, [plugin]);
    }
    const request = new Request('http://test/');
    expect(await (await hub.requestApi({ scope: 'host' }, 'example', request)).json()).toEqual({ owner: 'host' });
    expect(await (await hub.requestApi({ scope: 'workspace', workspaceId: 'two' }, 'example', request)).json()).toEqual(
      { owner: 'two' },
    );
    expect((await hub.requestApi({ scope: 'workspace', workspaceId: 'missing' }, 'example', request)).status).toBe(404);
    const session = host();
    hub.register({ id: 'session', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: session.host });
    await expect(hub.removeWorkspace('one')).rejects.toThrow('live sessions');
    await hub.closeSession('session');
    expect(hub.workspaces()).toHaveLength(2);
    await hub.removeWorkspace('one');
    expect(closed).toEqual(['one']);
    await hub.close();
    expect(closed.sort()).toEqual(['host', 'one', 'two']);
  });

  it('exposes public routes from the global level only, and none once closed', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const publicRoutes = { paths: ['/extension'], authenticate: () => true };
    const handler = { fetch: () => new Response('ok'), close: () => undefined };
    await hub.serveScope(undefined, [
      defineEffectServerPlugin({
        name: 'browse',
        host: {
          roots: [],
          contributions: {
            api: [
              defineRoute({ basePath: 'browse', publicRoutes, start: () => handler }),
              defineRoute({ basePath: 'plain', start: () => handler }),
            ],
          },
        },
      }),
    ]);
    // The generation leases each request, so the served handler wraps the package's own one.
    const served = hub.publicApi('browse');
    expect(served?.routes).toEqual(publicRoutes);
    expect(await (await served!.handler.fetch(new Request('http://po.local/extension'))).text()).toBe('ok');
    expect(hub.publicApi('plain')).toBeUndefined();
    expect(hub.publicApi('missing')).toBeUndefined();
    await hub.close();
    expect(hub.publicApi('browse')).toBeUndefined();
  });

  it('hands a host API only a validated traceparent, never trace state or baggage', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const echo: PoApi = {
      basePath: 'trace',
      start: () => ({
        fetch: (incoming) => Response.json(Object.fromEntries(incoming.headers)),
        close: () => undefined,
      }),
    };
    await hub.serveScope(undefined, [
      defineEffectServerPlugin({ name: 'trace', host: { roots: [], contributions: { api: [defineRoute(echo)] } } }),
    ]);
    const headers = async (traceparent: string) =>
      (
        await hub.requestApi(
          { scope: 'host' },
          'trace',
          new Request('http://test/', { headers: { traceparent, tracestate: 'a=1', baggage: 'b=2', 'x-kept': '1' } }),
        )
      ).json();
    const valid = `00-${'a'.repeat(32)}-${'1'.repeat(16)}-01`;
    expect(await headers(valid)).toEqual({ traceparent: valid, 'x-kept': '1' });
    expect(await headers(`00-${'0'.repeat(32)}-${'1'.repeat(16)}-01`)).toEqual({ 'x-kept': '1' });
    await hub.close();
  });
  it('answers a workspace request from the global level when the workspace leaves the API to it', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const api = (basePath: string, level: string): PoApi => ({
      basePath,
      start: () => ({ fetch: () => Response.json({ level }), close: () => undefined }),
    });
    // Shaped as po-build generates a root-bound global API: a workspace level that finds the global
    // level running the package leaves the API to it, and declares only what is its own.
    // The host root binds its APIs; the workspace mount skips the cascaded copy while the host runs it.
    const plugin = defineEffectServerPlugin({
      name: 'readiness',
      host: {
        roots: [defineRoot(Effect.void)],
        contributions: { api: [defineRoute(api('voice', 'host')), defineRoute(api('tasks', 'host'))] },
      },
      workspace: { roots: [], contributions: { api: [defineRoute(api('tasks', 'workspace'))] } },
    });
    await hub.serveScope(undefined, [plugin]);
    await hub.serveScope({ scope: 'workspace', workspaceId: 'one', workspaceRoot: '/one', onNotice: vi.fn() }, [
      plugin,
    ]);
    const mount = { scope: 'workspace', workspaceId: 'one' } as const;
    const read = async (basePath: string) =>
      (await hub.requestApi(mount, basePath, new Request('http://test/'))).json();

    expect(await read('voice')).toEqual({ level: 'host' });
    expect(await read('tasks')).toEqual({ level: 'workspace' });
    expect((await hub.requestApi(mount, 'missing', new Request('http://test/'))).status).toBe(404);
    // A workspace the hub does not serve has nothing to fall back from.
    expect(
      (await hub.requestApi({ scope: 'workspace', workspaceId: 'two' }, 'voice', new Request('http://test/'))).status,
    ).toBe(404);
    await hub.close();
  });

  it('asks the host for an API of a workspace whose scope it does not serve', async () => {
    const unservedWorkspaceApi = vi.fn((workspaceId: string, basePath: string) =>
      basePath === 'settings' ? { fetch: () => Response.json({ workspaceId }), close: () => undefined } : undefined,
    );
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      unservedWorkspaceApi,
    });
    await hub.serveScope(undefined, []);
    await hub.serveScope(
      { scope: 'workspace', workspaceId: 'served', workspaceRoot: '/served', onNotice: vi.fn() },
      [],
    );
    const request = (workspaceId: string, basePath: string) =>
      hub.requestApi({ scope: 'workspace', workspaceId }, basePath, new Request('http://test/'));

    expect(await (await request('sandboxed', 'settings')).json()).toEqual({ workspaceId: 'sandboxed' });
    expect((await request('sandboxed', 'git')).status).toBe(404);
    // A served workspace answers from its own scope chain only.
    expect((await request('served', 'settings')).status).toBe(404);
    expect(unservedWorkspaceApi).not.toHaveBeenCalledWith('served', expect.anything());
    await hub.close();
  });

  it('joins an aborted direct scope request and propagates its opaque rejection verbatim', async () => {
    const rejected = new Error('opaque rejection');
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      unservedWorkspaceApi: () => ({
        async fetch(incoming) {
          entered();
          await waiting;
          expect(incoming.signal.aborted).toBe(true);
          throw rejected;
        },
        close: () => undefined,
      }),
    });
    const request = hub.requestApi(
      { scope: 'workspace', workspaceId: 'sandboxed' },
      'settings',
      new Request('http://test/', { signal: controller.signal }),
    );
    const settled = vi.fn();
    void request.then(settled, settled);
    try {
      await started;
      controller.abort();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(settled).not.toHaveBeenCalled();
      release();
      await expect(request).rejects.toBe(rejected);
    } finally {
      release();
      await hub.close();
    }
  });

  it('installs append-only, replacing a changed build and restoring it when the new build fails', async () => {
    const onNotice = vi.fn();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      onNotice,
    });
    const events: string[] = [];
    const versioned = (version: string): PoEffectServerPlugin =>
      scopePlugin(
        'example',
        (_scope, host) => {
          events.push(`apply ${version}`);
          const registration = host.registerApi({
            basePath: 'example',
            start: (apiContext) => ({
              fetch: () => Response.json({ version, owner: apiContext.workspaceId }),
              close: () => {
                events.push(`close ${version}`);
              },
            }),
          });
          return () => registration.dispose();
        },
        { level: 'workspace' },
      );
    const mount = { scope: 'workspace', workspaceId: 'one' } as const;
    await expect(hub.installPackages(mount, [])).rejects.toThrow('not served');
    await hub.serveScope({ scope: 'workspace', workspaceId: 'one', workspaceRoot: '/one', onNotice: vi.fn() });
    await expect(
      hub.serveScope({ scope: 'workspace', workspaceId: 'one', workspaceRoot: '/one', onNotice: vi.fn() }),
    ).rejects.toThrow('already served');
    hub.registerWorkspace({ id: 'one', root: '/one', name: 'Named', available: true });
    const workspaceEvents: string[] = [];
    hub.onEvent((event) => workspaceEvents.push(event.kind));
    const read = async () => (await hub.requestApi(mount, 'example', new Request('http://test/'))).json();
    const v1 = versioned('v1');
    await hub.installPackages(mount, [v1]);
    expect(await read()).toEqual({ version: 'v1', owner: 'one' });

    // The same build installs once, and a package missing from a later call stays installed.
    await hub.installPackages(mount, [v1]);
    await hub.installPackages(mount, []);
    expect(events).toEqual(['apply v1']);

    // A changed build replaces the old one two-phase: it applies beside the running build, which closes only
    // once the new one is live, so the workspace never sees a gap.
    await hub.installPackages(mount, [versioned('v2')]);
    expect(await read()).toEqual({ version: 'v2', owner: 'one' });
    // Retirement drains asynchronously after publication.
    await vi.waitFor(() => expect(events).toEqual(['apply v1', 'apply v2', 'close v1']));
    // A reload is not a removal, and the workspace keeps its record.
    expect(workspaceEvents.filter((kind) => kind !== 'revisions')).toEqual([]);
    expect(hub.workspaces()).toEqual([{ id: 'one', root: '/one', name: 'Named', available: true }]);

    // A changed build that fails to apply brings the previous build back.
    const broken: PoEffectServerPlugin = scopePlugin(
      'example',
      () => {
        throw new Error('broken build');
      },
      { level: 'workspace' },
    );
    await hub.installPackages(mount, [broken]);
    expect(await read()).toEqual({ version: 'v2', owner: 'one' });
    // Two-phase: the failed candidate mounted beside v2, which never stopped.
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('its previous build remains active'));

    // A required package that cannot install fails the call and leaves the others installed.
    await expect(
      hub.installPackages(mount, [
        {
          declaration: {
            packageName: 'required',
            entry: 'server',
            module: '/required.js',
            scopes: ['workspace'],
            owners: [{ preset: 'default', layer: 'default' }],
            required: true,
          },
          plugin: scopePlugin(
            'required',
            () => {
              throw new Error('required package');
            },
            { level: 'workspace' },
          ),
        },
      ]),
    ).rejects.toThrow('required package');
    expect(await read()).toEqual({ version: 'v2', owner: 'one' });

    // Only an explicit uninstall removes a package; it resolves with what stays installed.
    expect(await hub.uninstallPackages(mount, ['example'])).toEqual([]);
    expect(events.at(-1)).toBe('close v2');
    expect((await hub.requestApi(mount, 'example', new Request('http://test/'))).status).toBe(404);
    await expect(hub.uninstallPackages({ scope: 'workspace', workspaceId: 'missing' }, [])).rejects.toThrow(
      'is not served',
    );
    const settled = events.length;
    await hub.close();
    expect(events).toHaveLength(settled);
  });

  it('announces a workspace once its first packages install and discards a scope whose packages fail', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const kinds: string[] = [];
    hub.onEvent((event) => kinds.push(event.kind));
    const events: string[] = [];
    const announced = (): boolean => hub.workspaces().some((workspace) => workspace.id === 'one');
    const recording: PoEffectServerPlugin = scopePlugin(
      'recording',
      () => {
        events.push(`apply announced=${String(announced())}`);
        return () => {
          events.push('dispose');
        };
      },
      { level: ['host', 'workspace'] },
    );
    const required = (scope: 'host' | 'workspace'): LoadedServerPackage => ({
      declaration: {
        packageName: 'required',
        entry: 'server',
        module: '/required.js',
        scopes: [scope],
        owners: [{ preset: 'default', layer: 'default' }],
        required: true,
      },
      plugin: scopePlugin(
        'required',
        () => {
          throw new Error(`required ${scope} package`);
        },
        { level: scope },
      ),
    });

    // A global scope whose packages fail is discarded, so the server can serve a fresh one.
    await expect(hub.serveScope(undefined, [recording, required('host')])).rejects.toThrow('required host package');
    expect(events).toEqual(['apply announced=false', 'dispose']);
    await hub.serveScope(undefined, [recording]);
    expect(events.splice(0)).toEqual(['apply announced=false', 'dispose', 'apply announced=false']);

    // A workspace is not announced while its packages install, nor when one of them fails.
    const workspace = { scope: 'workspace', workspaceId: 'one', workspaceRoot: '/one', onNotice: vi.fn() } as const;
    await expect(hub.serveScope(workspace, [recording, required('workspace')])).rejects.toThrow(
      'required workspace package',
    );
    expect(events).toEqual(['apply announced=false', 'dispose']);
    expect(announced()).toBe(false);
    expect(kinds).toEqual([]);
    await expect(hub.installPackages({ scope: 'workspace', workspaceId: 'one' }, [])).rejects.toThrow('not served');

    // Serving it again starts clean, and the workspace is announced once its packages are in.
    await hub.serveScope(workspace, [recording]);
    expect(events).toEqual(['apply announced=false', 'dispose', 'apply announced=false']);
    expect(hub.workspaces()).toEqual([{ id: 'one', root: '/one', available: true }]);
    expect(kinds).toEqual(['workspace_upsert']);
    await hub.close();
  });

  it('nests each session below the workspace and global scopes its packages bind into', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const runtime = defineServiceContract<{ id: string }>()('test/hub-runtime', {
      scope: 'host',
      description: 'Test runtime.',
    });
    const inventory = defineServiceContract<{ id: string }>()('test/hub-inventory', {
      scope: 'workspace',
      description: 'Test inventory.',
    });
    const providing = <T>(name: string, contract: PoServiceContract<T>, value: T): PoEffectServerPlugin =>
      scopePlugin(
        name,
        async (scope) => {
          await scope.provide(contract, value);
        },
        { level: contract.scope },
      );
    await hub.serveScope();
    await hub.installPackages({ scope: 'host' }, [providing('runtime', runtime, { id: 'v1' })]);
    await hub.serveScope({ scope: 'workspace', workspaceId: 'one', workspaceRoot: '/one', onNotice: vi.fn() });
    await hub.installPackages({ scope: 'workspace', workspaceId: 'one' }, [
      providing('inventory', inventory, { id: 'one' }),
    ]);

    // A session installs as the server does: its own scope, opened below the hub's.
    const injected: unknown[] = [];
    const unwound = vi.fn();
    const inOne = await PoServerScope.open('session', await hub.sessionParentScope('one'));
    await inOne.serve({
      platform: createNodePlatform(),
      host: createPoServerHost({
        scope: 'session',
        context: { scope: 'session', sessionId: 'in-one', cwd: '/one', onNotice: vi.fn() },
      }),
    });
    await inOne.install([
      scopePlugin(
        'consumer',
        (scope) => {
          injected.push(scope.resolve(runtime), scope.resolve(inventory));
          return unwound;
        },
        { inject: [runtime, inventory] },
      ),
    ]);
    expect(injected).toEqual([{ id: 'v1' }, { id: 'one' }]);
    const inTwo = await PoServerScope.open('session', await hub.sessionParentScope('two'));
    const unplaced = await PoServerScope.open('session', await hub.sessionParentScope(undefined));
    expect(inTwo.resolve(inventory)).toBeUndefined();
    expect(unplaced.resolve(runtime)).toEqual({ id: 'v1' });

    // The levels outlive a reload, so open sessions see the new build's binding, and a session
    // package that injects it restarts against the new one rather than keeping the disposed one.
    await hub.installPackages({ scope: 'host' }, [providing('runtime', runtime, { id: 'v2' })]);
    expect(inTwo.resolve(runtime)).toEqual({ id: 'v2' });
    // Descendants reconcile on their own queue and retire old generations in the background.
    await vi.waitFor(() => expect(unwound).toHaveBeenCalledOnce());
    expect(injected.slice(2)).toEqual([{ id: 'v2' }, { id: 'one' }]);

    await hub.removeWorkspace('one');
    expect(unwound).toHaveBeenCalledTimes(2);
    expect([inOne.disposed, inTwo.disposed]).toEqual([true, false]);
    await hub.close();
    expect([inTwo.disposed, unplaced.disposed]).toEqual([true, true]);
    await expect(hub.sessionParentScope(undefined)).rejects.toThrow('The headless hub is closed.');
  });

  it('isolates identical workspace channels and chooses the nearest mounted scope', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    for (const id of ['one', 'two'])
      hub.register({ id, workspaceId: id, name: id, cwd: `/${id}`, createdAt: 'now', host: host().host });
    const received: string[] = [];
    const channel = (owner: string): PoHubChannel => ({
      frameType: 'shared',
      receive: (scope) => {
        received.push(`${owner}:${scope.sessionId}`);
      },
      start: (channelHost) => ({
        payloadFor: () => ({ owner, sessions: channelHost.sessions().map((session) => session.sessionId) }),
        close: vi.fn(),
      }),
    });
    hub.registerChannel(channel('host'));
    hub.registerChannel(channel('workspace-one'), { scope: 'workspace', workspaceId: 'one' });
    hub.registerChannel(channel('workspace-two'), { scope: 'workspace', workspaceId: 'two' });
    expect(hub.channelFrames('one')[0]?.payload).toEqual({ owner: 'workspace-one', sessions: ['one'] });
    hub.receiveChannel('two', 'shared', {}, 'client');
    expect(received).toEqual(['workspace-two:two']);
    hub.registerChannel(channel('session-one'), { scope: 'session', sessionId: 'one' });
    expect(hub.channelFrames('one')[0]?.payload).toEqual({ owner: 'session-one', sessions: ['one'] });
    await hub.close();
  });

  it('gives channels the session context its host computed', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const sessionContext = Object.freeze({
      sessionId: 'child',
      workspaceId: 'ws',
      workspaceRoot: '/repo',
      checkoutRoot: '/worktrees/feature',
      cwd: '/worktrees/feature',
      parentSessionId: 'parent',
    });
    const added: unknown[] = [];
    hub.registerChannel({
      frameType: 'context',
      start: () => ({ payloadFor: () => undefined, sessionAdded: (scope) => added.push(scope), close: vi.fn() }),
    });
    hub.register({
      id: 'child',
      workspaceId: 'ws',
      name: 'Child',
      cwd: '/worktrees/feature',
      createdAt: 'now',
      parentSessionId: 'parent',
      host: { ...host().host, sessionContext },
    });

    expect(added).toEqual([expect.objectContaining({ sessionId: 'child', sessionContext })]);
    await hub.close();
  });

  it('hands a session to the narrowest channel mount and back when it is released', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const lifecycle: string[] = [];
    const channel = (owner: string): PoHubChannel => ({
      frameType: 'shared',
      start: (channelHost) => ({
        payloadFor: () => undefined,
        sessionAdded: (scope) => lifecycle.push(`${owner}:added:${scope.sessionId}`),
        sessionRemoved: (sessionId) => lifecycle.push(`${owner}:removed:${sessionId}`),
        close: () => lifecycle.push(`${owner}:closed:${channelHost.sessions().length}`),
      }),
    });

    hub.registerChannel(channel('host'));
    hub.register({ id: 'one', workspaceId: 'ws', name: 'One', cwd: '/ws', createdAt: 'now', host: host().host });
    expect(lifecycle).toEqual(['host:added:one']);

    const releaseWorkspace = hub.registerChannel(channel('workspace'), { scope: 'workspace', workspaceId: 'ws' });
    expect(lifecycle).toEqual(['host:added:one', 'host:removed:one', 'workspace:added:one']);

    releaseWorkspace();
    expect(lifecycle.slice(3)).toEqual(['workspace:closed:1', 'host:added:one']);
    await hub.close();
  });

  it('serves a mirror of a container session only from channels mounted on that session', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const lifecycle: string[] = [];
    const seen = new Map<string, () => readonly { sessionId: string }[]>();
    const channel = (owner: string): PoHubChannel => ({
      frameType: 'tasks',
      start: (channelHost) => {
        seen.set(owner, () => channelHost.sessions());
        return {
          payloadFor: (scope) => ({ owner, session: scope.sessionId }),
          // A global channel that needs host state for a session, as the task graph does.
          sessionAdded: (scope) => {
            if (owner !== 'mirror' && scope.environment === undefined) throw new Error('no admitted environment');
            lifecycle.push(`${owner}:added:${scope.sessionId}`);
          },
          close: vi.fn(),
        };
      },
    });
    hub.registerChannel(channel('host'));
    hub.registerChannel(channel('workspace'), { scope: 'workspace', workspaceId: 'ws' });
    hub.register({
      id: 'local',
      workspaceId: 'other',
      name: 'Local',
      cwd: '/other',
      createdAt: 'now',
      environment: {},
      host: host().host,
    });
    const mirror = { ...host().host, agentSession: {} as NonNullable<HeadlessSessionHost['agentSession']> };
    expect(() =>
      hub.register({ id: 'mirror', workspaceId: 'ws', name: 'Mirror', cwd: '/ws', createdAt: 'now', host: mirror }),
    ).not.toThrow();
    expect(hub.channelFrames('mirror')).toEqual([]);
    expect(
      seen
        .get('host')?.()
        .map((scope) => scope.sessionId),
    ).toEqual(['local']);
    expect(seen.get('workspace')?.()).toEqual([]);

    hub.registerChannel(channel('mirror'), { scope: 'session', sessionId: 'mirror' });
    expect(hub.channelFrames('mirror')).toEqual([
      { type: 'tasks', sessionId: 'mirror', payload: { owner: 'mirror', session: 'mirror' } },
    ]);
    expect(lifecycle).toEqual(['host:added:local', 'mirror:added:mirror']);
    await hub.close();
  });

  it('keeps a shadowed channel out of the session it no longer serves', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.register({ id: 'one', workspaceId: 'ws', name: 'One', cwd: '/ws', createdAt: 'now', host: host().host });
    const seen = new Map<string, () => readonly { sessionId: string }[]>();
    const channel = (owner: string): PoHubChannel => ({
      frameType: 'shared',
      start: (channelHost) => {
        seen.set(owner, () => channelHost.sessions());
        return { payloadFor: () => ({ owner }), close: vi.fn() };
      },
    });

    hub.registerChannel(channel('host'));
    hub.registerChannel(channel('workspace'), { scope: 'workspace', workspaceId: 'ws' });

    expect(
      seen
        .get('workspace')?.()
        .map((scope) => scope.sessionId),
    ).toEqual(['one']);
    expect(seen.get('host')?.()).toEqual([]);
    await hub.close();
  });

  it('delivers a workspace method to the session channel that can publish its reply', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.register({ id: 'one', workspaceId: 'ws', name: 'One', cwd: '/ws', createdAt: 'now', host: host().host });
    const received: string[] = [];
    const channel = (owner: string): PoHubChannel => ({
      frameType: 'shared',
      receive: () => received.push(owner),
      start: () => ({ payloadFor: () => undefined, close: vi.fn() }),
    });
    let receive: ((sessionId: string) => boolean | undefined) | undefined;
    await hub.serveScope({ scope: 'workspace', workspaceId: 'ws', workspaceRoot: '/ws', onNotice: vi.fn() });
    await hub.installPackages({ scope: 'workspace', workspaceId: 'ws' }, [
      scopePlugin(
        'workspace-channel',
        (_scope, host) => {
          const server = host;
          const registration = server.registerChannel(channel('workspace'));
          receive = (sessionId) => server.context.receiveChannel?.(sessionId, 'shared', {}, 'client');
          return () => registration.dispose();
        },
        { level: 'workspace' },
      ),
    ]);
    hub.registerChannel(channel('session'), { scope: 'session', sessionId: 'one' });

    expect(receive?.('one')).toBe(true);
    expect(received).toEqual(['session']);
    expect(receive?.('missing')).toBe(false);
    await hub.close();
  });

  it('authenticates a channel-owned session API call as the hub', async () => {
    const authority = { actor: { kind: 'host' as const }, recheck: () => true };
    const admitted: unknown[] = [];
    const requests: Array<Record<string, string>> = [];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      hubToken: () => 'hub-token',
      requestSessionApi: (_scope, request) => {
        admitted.push(request.voiceAuthority);
        requests.push(Object.fromEntries(new Headers(request.headers).entries()));
        return Promise.resolve(Response.json({ ok: true }));
      },
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    let call: ((headers?: Record<string, string>) => Promise<Response>) | undefined;
    hub.registerChannel({
      frameType: 'calls',
      start: (channelHost) => {
        call = (headers) =>
          channelHost.requestSessionApi(
            { sessionId: 'one', cwd: '/repo' },
            {
              voiceAuthority: authority,
              basePath: 'runner',
              path: '/hub/state',
              method: 'GET',
              ...(headers === undefined ? {} : { headers }),
            },
          );
        return { payloadFor: () => undefined, close: vi.fn() };
      },
    });

    await call?.({ 'x-po-voice-actor': '{"kind":"host"}' });
    expect(requests[0]?.['x-po-voice-actor']).toBeUndefined();
    expect(requests[0]?.authorization).toBe('Bearer hub-token');

    await call?.({ authorization: 'Bearer caller-token' });
    expect(requests[1]?.authorization).toBe('Bearer caller-token');

    // A browser call reaches the same session API through requestApi and keeps its own headers.
    await hub.requestApi({ scope: 'session', sessionId: 'one' }, 'runner', new Request('http://po.local/hub/state'));
    expect(requests[2]?.authorization).toBeUndefined();
    expect(admitted).toEqual([authority, undefined, undefined]);
    await hub.close();
  });

  it('registers isolated direct runtimes without a command-frame channel', () => {
    const first = host();
    const second = host();
    const manager = { create: vi.fn(async () => first.host), closeSession: vi.fn(async () => undefined) } as never;
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager });

    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: first.host });
    hub.register({ id: 'two', name: 'Two', cwd: '/repo', createdAt: 'now', host: second.host });

    expect(hub.runtime('one')).toBe(first.host.runtime);
    expect(hub.runtime('two')).toBe(second.host.runtime);
    expect(hub.snapshot().map((session) => session.id)).toEqual(['one', 'two']);
  });

  it('starts channels once and supplies snapshots and targeted delivery', () => {
    const session = host();
    const manager = { create: vi.fn(), closeSession: vi.fn() } as never;
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    const receive = vi.fn();
    const close = vi.fn();
    const channel: PoHubChannel = {
      frameType: 'test',
      receive: (scope, payload, connection) => receive(scope, payload, connection),
      start(channelHost) {
        expect(channelHost.sessions()).toEqual([{ sessionId: 'one', cwd: '/repo', name: 'One' }]);
        return { payloadFor: () => ({ ready: true }), close };
      },
    };

    hub.registerChannel(channel);
    expect(hub.channelTypes()).toEqual(['test']);
    expect(hub.channelFrames('one')).toEqual([{ type: 'test', sessionId: 'one', payload: { ready: true } }]);
    hub.receiveChannel('one', 'test', { ok: true }, 'connection');
    expect(receive).toHaveBeenCalledWith(
      { sessionId: 'one', cwd: '/repo', name: 'One' },
      { ok: true },
      { connectionId: 'connection', hostOwnerVerified: false },
    );
  });

  it('mounts package channels into the hub table and owns their full lifecycle', async () => {
    const first = host();
    const second = host();
    const closeSession = vi.fn(async () => undefined);
    const manager = { closeSession } as never;
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager });
    hub.register({ id: 'first', name: 'First', cwd: '/first', createdAt: 'now', host: first.host });
    const sessionAdded = vi.fn();
    const sessionRemoved = vi.fn();
    const receive = vi.fn();
    const disconnected = vi.fn();
    const close = vi.fn();
    const channel: PoHubChannel = {
      frameType: 'package-channel',
      receive,
      disconnected,
      start(channelHost) {
        expect(channelHost.sessions()).toEqual([{ sessionId: 'first', cwd: '/first', name: 'First' }]);
        return {
          payloadFor: (scope) => ({ sessionId: scope.sessionId }),
          sessionAdded,
          sessionRemoved,
          close,
        };
      },
    };

    await hub.serveScope();
    await hub.installPackages({ scope: 'host' }, [
      scopePlugin(
        'package-channel',
        (_scope, host) => {
          if (!host) throw new Error('no host');
          const registration = host.registerChannel(channel);
          return () => registration.dispose();
        },
        { level: 'host' },
      ),
    ]);
    expect(hub.channelTypes()).toEqual(['package-channel']);
    expect(sessionAdded).toHaveBeenCalledWith({ sessionId: 'first', cwd: '/first', name: 'First' });

    hub.register({ id: 'second', name: 'Second', cwd: '/second', createdAt: 'now', host: second.host });
    expect(sessionAdded).toHaveBeenCalledWith({ sessionId: 'second', cwd: '/second', name: 'Second' });
    expect(hub.channelFrames('first')).toEqual([
      { type: 'package-channel', sessionId: 'first', payload: { sessionId: 'first' } },
    ]);
    hub.receiveChannel('second', 'package-channel', { ok: true }, 'connection');
    expect(receive).toHaveBeenCalledWith(
      { sessionId: 'second', cwd: '/second', name: 'Second' },
      { ok: true },
      { connectionId: 'connection', hostOwnerVerified: false },
    );
    hub.disconnectChannels('connection');
    expect(disconnected).toHaveBeenCalledWith({ connectionId: 'connection' });

    await hub.closeSession('first');
    expect(sessionRemoved).toHaveBeenCalledWith('first');
    await hub.close();
    expect(close).toHaveBeenCalledOnce();
    expect(closeSession).toHaveBeenCalledWith('second');
    expect(hub.channelTypes()).toEqual([]);
  });

  it('routes channel publications and closes duplicate and removed registrations', async () => {
    const notices: string[] = [];
    const session = host();
    const manager = { closeSession: vi.fn(async () => undefined) } as never;
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager,
      onNotice: (notice) => notices.push(notice),
    });
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    let channelHost: Parameters<PoHubChannel['start']>[0] | undefined;
    const sessionAdded = vi.fn();
    const sessionRemoved = vi.fn();
    const disconnected = vi.fn();
    const close = vi.fn();
    const release = hub.registerChannel({
      frameType: 'updates',
      disconnected,
      start(hostApi) {
        channelHost = hostApi;
        return { payloadFor: () => undefined, sessionAdded, sessionRemoved, close };
      },
    });

    channelHost?.publish('one', { value: 1 });
    expect(channelHost?.publishToConnection?.('', 'one', { value: 2 })).toBe(false);
    expect(channelHost?.publishToConnection?.('client', 'missing', { value: 2 })).toBe(false);
    expect(channelHost?.publishToConnection?.('client', 'one', { value: 2 })).toBe(false);
    hub.bindChannelConnection?.('client', {
      connection: () => ({ connectionId: 'client' }),
      subscribed: (id) => id === 'one',
    });
    expect(channelHost?.publishToConnection?.('client', 'one', { value: 2 })).toBe(true);
    const media = {
      hubConnectionId: 'client',
      mediaConnectionId: 'media',
      registrationId: 'registration',
      registrationGeneration: 1,
      verifiedPrincipal: 'member',
      originHostId: 'host',
      logicalDeviceId: 'device',
      instanceId: 'tab',
    };
    let allowed = true;
    hub.bindChannelConnection?.('client', {
      connection: () => ({ connectionId: 'client', mediaRegistration: media, canInteract: () => allowed }),
      subscribed: () => true,
    });
    const send = (registration: typeof media) =>
      channelHost?.publishToConnection?.('client', 'one', 'private', registration);
    for (const key of Object.keys(media)) expect(send({ ...media, [key]: 'forged' })).toBe(false);
    allowed = false;
    expect(send(media)).toBe(false);
    expect(events).not.toContainEqual(expect.objectContaining({ payload: 'private' }));
    allowed = true;
    expect(send(media)).toBe(true);
    expect(events).toContainEqual({ kind: 'channel', frameType: 'updates', sessionId: 'one', payload: { value: 1 } });
    expect(events).toContainEqual({
      kind: 'channel',
      frameType: 'updates',
      sessionId: 'one',
      payload: { value: 2 },
      connectionId: 'client',
    });

    hub.registerChannel({ frameType: 'updates', start: () => ({ payloadFor: () => undefined, close: vi.fn() }) });
    expect(notices).toContain("hub channel 'updates' is already registered");
    hub.disconnectChannels('');
    hub.disconnectChannels('client');
    expect(disconnected).toHaveBeenCalledWith({ connectionId: 'client' });
    await hub.closeSession('one');
    expect(sessionRemoved).toHaveBeenCalledWith('one');
    release();
    release();
    expect(close).toHaveBeenCalledOnce();
  });

  it('tells channels a session was deleted only on an explicit removal, never on a close', async () => {
    const notices: string[] = [];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      onNotice: (notice) => notices.push(notice),
    });
    const deleted: string[] = [];
    hub.registerChannel({
      frameType: 'broken',
      start: () => ({
        payloadFor: () => undefined,
        sessionDeleted: () => {
          throw new Error('cleanup failed');
        },
        close: vi.fn(),
      }),
    });
    hub.registerChannel({
      frameType: 'updates',
      start: () => ({ payloadFor: () => undefined, sessionDeleted: (id) => deleted.push(id), close: vi.fn() }),
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });

    await hub.closeSession('one', { keepDormant: true });
    expect(deleted).toEqual([]);
    hub.notifySessionRemoved('one');
    expect(deleted).toEqual(['one']);
    expect(notices).toEqual([expect.stringContaining("hub channel 'broken' removal of one failed")]);
    await hub.close();
  });
  it('reports all channel cleanup failures without a notice callback and continues delivery', async () => {
    const warn = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const failure = () => {
      throw new Error('channel cleanup failed');
    };
    const delivered = vi.fn();
    const channel = (frameType: string, notify: (id: string) => void) => ({
      frameType,
      start: () => ({
        payloadFor: () => undefined,
        close: vi.fn(),
        sessionDeleted: notify,
        sessionPermanentlyDeleted: notify,
        workspaceDeleted: notify,
      }),
    });
    try {
      hub.registerChannel(channel('broken', failure));
      hub.registerChannel(channel('listening', delivered));
      hub.notifySessionRemoved('removed');
      hub.notifySessionDeleted('deleted');
      hub.notifyWorkspaceDeleted('workspace');
      expect(delivered.mock.calls).toEqual([['removed'], ['deleted'], ['workspace']]);
      expect(warn.mock.calls).toEqual([
        [expect.any(String), expect.stringContaining('removal of removed failed (Error: channel cleanup failed)')],
        [expect.any(String), expect.stringContaining('deletion of deleted failed (Error: channel cleanup failed)')],
        [expect.any(String), expect.stringContaining('deletion of workspace failed (Error: channel cleanup failed)')],
      ]);
    } finally {
      warn.mockRestore();
      await hub.close();
    }
  });

  it('preserves dormant metadata until permanent deletion across repeated opens', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    for (let cycle = 0; cycle < 2; cycle++) {
      hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
      hub.setSessionPendingApprovals?.('one', 2);
      await hub.closeSession('one', { keepDormant: true });
      hub.notifyDormantChanged('one');
      expect(hub.sessionPendingApprovalCount?.('one')).toBe(2);
      hub.notifySessionRemoved('one');
      expect(hub.sessionPendingApprovalCount?.('one')).toBe(2);
      hub.notifySessionDeleted('one');
      expect(hub.sessionPendingApprovalCount?.('one')).toBeUndefined();
      expect(hub.lifecycle.list()).toEqual([]);
    }
    await hub.close();
  });

  it('announces permanent deletion only through its own notices, not sandbox hand-off removal', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const events: string[] = [];
    hub.registerChannel({
      frameType: 'lifecycle',
      start: () => ({
        payloadFor: () => undefined,
        sessionDeleted: (id) => events.push(`removed:${id}`),
        sessionPermanentlyDeleted: (id) => events.push(`session:${id}`),
        workspaceDeleted: (id) => events.push(`workspace:${id}`),
        close: vi.fn(),
      }),
    });
    hub.notifySessionRemoved('moved');
    expect(events).toEqual(['removed:moved']);
    hub.notifySessionDeleted('gone');
    hub.notifyWorkspaceDeleted('ws');
    expect(events).toEqual(['removed:moved', 'session:gone', 'workspace:ws']);
    await hub.close();
  });
  it('owns session creation, API availability, exit cleanup, and idempotent shutdown', async () => {
    const session = host();
    const active = host();
    const closeSession = vi.fn(async () => undefined);
    const manager = { create: vi.fn(async () => session.host), closeSession } as never;
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager });
    hub.register({ id: 'active', name: 'Active', cwd: '/active', createdAt: 'now', host: active.host });
    const created = await hub.create({ sessionId: 'created', sessionName: 'Created', cwd: '/created' } as never);
    expect(created.id).toBe('created');
    expect(hub.runtime('created')).toBe(session.host.runtime);
    expect(await hub.requestSessionApi({ sessionId: 'created', cwd: '/created' }, {} as never)).toMatchObject({
      status: 404,
    });
    expect(() => hub.register(created)).toThrow("Session 'created' is already registered");

    session.exit();
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith('created'));
    expect(hub.session('created')).toBeUndefined();
    await hub.closeSession('missing');
    await hub.close();
    expect(closeSession).toHaveBeenCalledWith('active');
    expect(hub.snapshot()).toEqual([]);
    await hub.close();
    expect(closeSession).toHaveBeenCalledTimes(2);
    await expect(hub.create({} as never)).rejects.toThrow('closed');
  });

  it('reconciles dormant groups before registration and publishes only the reconciled snapshot', async () => {
    const makeHost = (journalGroups: string[]) => {
      const created = host();
      const setGroups = vi.fn(async (next: readonly string[]) => {
        created.emitFrame({ type: 'session_groups_changed', groups: [...next] });
      });
      created.host.runtime = {
        ...created.host.runtime,
        setGroups,
        readSessionMetadata: vi.fn(async () => ({ groups: journalGroups })),
      } as never;
      return { created, setGroups };
    };
    const edited = makeHost(['stale']);
    const cleared = makeHost(['stale']);
    const kept = makeHost(['saved']);
    const hosts = new Map([
      ['edited', edited.created.host],
      ['cleared', cleared.created.host],
      ['kept', kept.created.host],
    ]);
    const manager = {
      create: vi.fn(async (opts: { sessionId: string }) => hosts.get(opts.sessionId)!),
      closeSession: vi.fn(async () => undefined),
    } as never;
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager });

    const seenEdited: PoSessionGroups[] = [];
    const seenCleared: PoSessionGroups[] = [];
    hub.directEvents.subscribe(PO_SESSION_GROUPS_EVENT, 'edited', (p) => seenEdited.push(p as PoSessionGroups));
    hub.directEvents.subscribe(PO_SESSION_GROUPS_EVENT, 'cleared', (p) => seenCleared.push(p as PoSessionGroups));

    const s1 = await hub.create({
      sessionId: 'edited',
      sessionName: 'Edited',
      cwd: '/repo',
      reconcileGroups: ['ops'],
    } as never);
    expect(edited.setGroups).toHaveBeenCalledWith(['ops']);
    expect(s1.groups).toEqual(['ops']);
    expect(seenEdited).toEqual([{ name: 'Edited', groups: ['ops'] }]);

    const s2 = await hub.create({
      sessionId: 'cleared',
      sessionName: 'Cleared',
      cwd: '/repo',
      reconcileGroups: [],
    } as never);
    expect(cleared.setGroups).toHaveBeenCalledWith([]);
    expect(s2.groups).toEqual([]);
    expect(seenCleared).toEqual([{ name: 'Cleared', groups: [] }]);

    const s3 = await hub.create({ sessionId: 'kept', sessionName: 'Kept', cwd: '/repo' } as never);
    expect(kept.setGroups).not.toHaveBeenCalled();
    expect(s3.groups).toEqual(['saved']);

    await hub.close();
  });

  it('keeps each session API independent across dynamic creation and closure', async () => {
    const initial = host();
    const first = host();
    const second = host();
    const hosts = new Map([
      ['initial', initial.host],
      ['first', first.host],
      ['second', second.host],
    ]);
    const resources = new Map<string, { close(): void }>();
    const manager = {
      create: vi.fn(async (options: { sessionId: string }) => {
        const sessionHost = hosts.get(options.sessionId);
        if (sessionHost === undefined) throw new Error(`missing host ${options.sessionId}`);
        resources.set(options.sessionId, { close: vi.fn() });
        return sessionHost;
      }),
      closeSession: vi.fn(async (sessionId: string) => {
        resources.get(sessionId)?.close();
        resources.delete(sessionId);
      }),
    };
    let hub!: ReturnType<typeof createHeadlessHub>;
    hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: manager as never,
      createSession: async (request) => {
        const session = await hub.create({
          sessionId: request.name,
          sessionName: request.name,
          cwd: request.cwd,
          parentSessionId: request.parentSessionId,
          sessionProvenance: request.sessionProvenance,
        } as never);
        return { sessionId: session.id, cwd: session.cwd };
      },
      requestSessionApi: async (scope) =>
        resources.has(scope.sessionId)
          ? Response.json({ sessionId: scope.sessionId })
          : Response.json({ error: 'Session API unavailable.' }, { status: 404 }),
    });

    await hub.create({ sessionId: 'initial', sessionName: 'Initial', cwd: '/initial' } as never);
    expect((await hub.requestSessionApi({ sessionId: 'initial', cwd: '/initial' }, {} as never)).status).toBe(200);

    await hub.sessionService.create({ cwd: '/first', name: 'first', parentSessionId: 'initial' });
    await hub.sessionService.create({
      cwd: '/second',
      name: 'second',
      parentSessionId: 'initial',
      sessionProvenance: 'worktree',
    });
    expect(hub.snapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'second', parentSessionId: 'initial', sessionProvenance: 'worktree' }),
      ]),
    );
    expect((await hub.requestSessionApi({ sessionId: 'first', cwd: '/first' }, {} as never)).status).toBe(200);
    expect((await hub.requestSessionApi({ sessionId: 'second', cwd: '/second' }, {} as never)).status).toBe(200);

    await hub.closeSession('first');
    expect((await hub.requestSessionApi({ sessionId: 'first', cwd: '/first' }, {} as never)).status).toBe(404);
    expect((await hub.requestSessionApi({ sessionId: 'second', cwd: '/second' }, {} as never)).status).toBe(200);
    expect(hub.sessionService.isLive('second')).toBe(true);
    expect(hub.session('second')).toBeDefined();

    await hub.close();
    expect(hub.sessionService.isLive('second')).toBe(false);
    expect(manager.closeSession).toHaveBeenCalledWith('second');
  });

  it('owns direct-event subscriptions and replays retained state only when requested', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const session = host();
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: session.host });
    const first = vi.fn();
    const second = vi.fn();

    hub.directEvents.publish('updates', 'one', { ignored: true });
    const releaseFirst = hub.directEvents.subscribe('updates', 'one', first);
    const releaseSecond = hub.directEvents.subscribe('updates', 'one', second);
    hub.directEvents.publish('updates', 'one', { value: 1 });
    expect(first).toHaveBeenCalledWith({ value: 1 });
    expect(second).toHaveBeenCalledWith({ value: 1 });

    const replay = vi.fn();
    const releaseReplay = hub.directEvents.subscribe('updates', 'one', replay, { replayLatest: true });
    expect(replay).toHaveBeenCalledOnce();
    expect(replay).toHaveBeenCalledWith({ value: 1 });
    releaseReplay();

    releaseFirst();
    releaseFirst();
    hub.directEvents.publish('updates', 'one', { value: 2 });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
    releaseSecond();

    await hub.closeSession('one');
    const afterSessionClose = vi.fn();
    const releaseAfterSessionClose = hub.directEvents.subscribe('updates', 'one', afterSessionClose, {
      replayLatest: true,
    });
    expect(afterSessionClose).not.toHaveBeenCalled();
    releaseAfterSessionClose();

    await hub.close();
    const afterClose = vi.fn();
    const releaseAfterClose = hub.directEvents.subscribe('updates', 'one', afterClose);
    hub.directEvents.publish('updates', 'one', { value: 3 });
    releaseAfterClose();
    expect(afterClose).not.toHaveBeenCalled();
  });

  it('refuses unavailable lifecycle paths and ignores invalid channel targets', async () => {
    const notices: string[] = [];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      onNotice: (notice) => notices.push(notice),
    });

    await expect(
      hub.sessionService.create({ cwd: '/missing', name: 'missing', parentSessionId: 'parent' }),
    ).rejects.toThrow('cannot create sessions');
    expect((await hub.requestSessionApi({ sessionId: 'missing', cwd: '/missing' }, {} as never)).status).toBe(404);
    expect(hub.channelFrames('missing')).toEqual([]);

    const receive = vi.fn();
    hub.registerChannel({
      frameType: 'valid',
      receive,
      start: () => ({ payloadFor: () => undefined, close: vi.fn() }),
    });
    hub.receiveChannel('missing', 'valid', {}, 'connection');
    hub.receiveChannel('missing', 'valid', {}, '');
    hub.receiveChannel('missing', 'missing', {}, 'connection');
    expect(receive).not.toHaveBeenCalled();

    const release = hub.registerChannel({
      frameType: 'broken',
      start: () => {
        throw new Error('broken channel');
      },
    });
    release();
    expect(notices).toContain("hub channel 'broken' failed (Error: broken channel)");

    await hub.serveScope();
    await expect(hub.serveScope()).rejects.toThrow("The 'host' scope is already served.");
    await hub.close();
    await expect(hub.serveScope()).rejects.toThrow('closed');
  });

  it('reads child execution state without a turn and rejects unrelated or unsupported targets', async () => {
    const child = host();
    const state = { isIdle: true, hasPendingMessages: false };
    const readExecutionState = vi.fn(async () => state);
    const submitPrompt = vi.fn();
    Object.assign(child.host, { readExecutionState });
    Object.assign(child.host.runtime, { submitPrompt });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    for (const [id, parentSessionId, target] of [
      ['parent', undefined, host()],
      ['child', 'parent', child],
      ['sibling', 'parent', host()],
    ] as const) {
      hub.register({ id, parentSessionId, name: id, cwd: '/repo', createdAt: 'now', host: target.host });
    }
    try {
      await expect(hub.sessionService.readExecutionState!('child', { parentSessionId: 'parent' })).resolves.toEqual({
        ...state,
        awaitingInput: false,
      });
      for (const target of ['parent', 'sibling']) {
        await expect(hub.sessionService.readExecutionState!(target, { parentSessionId: 'child' })).rejects.toThrow(
          'Only the parent session can drive this session.',
        );
      }
      await expect(hub.sessionService.readExecutionState!('sibling', { parentSessionId: 'parent' })).rejects.toThrow(
        'The session cannot report execution state.',
      );
      await expect(hub.sessionService.readExecutionState!('missing')).rejects.toThrow('The session is not live.');
      expect(readExecutionState).toHaveBeenCalledOnce();
      expect(submitPrompt).not.toHaveBeenCalled();
    } finally {
      await hub.close();
    }
  });

  it('exposes live awaitingInput and pendingApprovalCount via readExecutionState without turning unknown into safe', async () => {
    const target = host();
    let frameListener: Parameters<HeadlessSessionHost['onPresentationFrame']>[0] | undefined;
    let hostState: PoHubSessionExecutionState = { isIdle: true, hasPendingMessages: false };
    Object.assign(target.host, {
      readExecutionState: vi.fn(async () => hostState),
      onPresentationFrame(listener: Parameters<HeadlessSessionHost['onPresentationFrame']>[0]) {
        frameListener = listener;
        return () => {
          if (frameListener === listener) frameListener = undefined;
        };
      },
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const register = () =>
      hub.register({ id: 'one', workspaceId: 'w', name: 'One', cwd: '/repo', createdAt: 'now', host: target.host });
    register();
    try {
      // Unreported approval count stays undefined (unknown), never 0.
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
      });

      // Live UI request / answer updates awaitingInput immediately.
      frameListener?.({ type: 'extension_ui_request', method: 'confirm', id: 'req-1' });
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: true,
      });
      frameListener?.({ type: 'extension_ui_answered', id: 'req-1' });
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
      });

      // Reported positive and explicit zero counts are preserved; invalid counts revert to unknown.
      hub.setSessionPendingApprovals?.('one', 2);
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 2,
      });
      hub.setSessionPendingApprovals?.('one', 0);
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      });
      hub.setSessionPendingApprovals?.('one', 1.5);
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
      });

      // Host-reported awaitingInput / pendingApprovalCount merge conservatively; invalid host count does not leak.
      hostState = { isIdle: true, hasPendingMessages: false, awaitingInput: true, pendingApprovalCount: 3 };
      hub.setSessionPendingApprovals?.('one', 1);
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: true,
        pendingApprovalCount: 3,
      });
      hostState = { isIdle: true, hasPendingMessages: false, pendingApprovalCount: -1 };
      hub.setSessionPendingApprovals?.('one', 1.5);
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
      });

      // Closing clears known approval counts so re-register starts unknown again.
      hub.setSessionPendingApprovals?.('one', 0);
      await hub.closeSession('one');
      hostState = { isIdle: true, hasPendingMessages: false };
      register();
      await expect(hub.sessionService.readExecutionState!('one')).resolves.toEqual({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
      });
    } finally {
      await hub.close();
    }
  });

  it('prompts and aborts a live session, only for its parent when one is named', async () => {
    const parent = host();
    const child = host();
    let settle: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const submitPrompt = vi.fn(async () => ({ settled }));
    const abort = vi.fn(async () => undefined);
    Object.assign(child.host.runtime, { submitPrompt, abort });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'parent', name: 'Parent', cwd: '/repo', createdAt: 'now', host: parent.host });
    hub.register({
      id: 'child',
      name: 'Child',
      cwd: '/repo',
      createdAt: 'now',
      parentSessionId: 'parent',
      host: child.host,
    });

    const receipt = await hub.sessionService.prompt!('child', 'diagnose', { parentSessionId: 'parent' });
    expect(submitPrompt).toHaveBeenCalledWith('diagnose');
    settle?.();
    await expect(receipt.settled).resolves.toBeUndefined();
    // A slash command the session ran instead of prompting its model is reported to the caller.
    expect(receipt).not.toHaveProperty('handledCommand');
    submitPrompt.mockResolvedValueOnce({ settled, handledCommand: true } as never);
    await expect(
      hub.sessionService.prompt!('child', '/goal -- diagnose', { parentSessionId: 'parent' }),
    ).resolves.toMatchObject({ handledCommand: true });

    await expect(hub.sessionService.prompt!('parent', 'escalate', { parentSessionId: 'child' })).rejects.toThrow(
      'Only the parent session can drive this session.',
    );
    await expect(hub.sessionService.prompt!('missing', 'hello')).rejects.toThrow('The session is not live.');

    await hub.sessionService.abort!('child', { parentSessionId: 'parent' });
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it('steers a live session only for its parent when one is named', async () => {
    const parent = host();
    const child = host();
    const steer = vi.fn(async () => undefined);
    Object.assign(child.host.runtime, { steer });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({ id: 'parent', name: 'Parent', cwd: '/repo', createdAt: 'now', host: parent.host });
    hub.register({
      id: 'child',
      name: 'Child',
      cwd: '/repo',
      createdAt: 'now',
      parentSessionId: 'parent',
      host: child.host,
    });

    await hub.sessionService.steer!('child', 'focus on the failing test', { parentSessionId: 'parent' });
    expect(steer).toHaveBeenCalledWith('focus on the failing test');

    const sender = { kind: 'human', name: 'From you, via Parent' } as const;
    await hub.sessionService.steer!('child', { text: 'rebase first', sender });
    expect(steer).toHaveBeenLastCalledWith(
      expect.objectContaining({ role: 'custom', customType: 'po-input', content: 'rebase first', details: { sender } }),
    );

    await expect(hub.sessionService.steer!('parent', 'take over', { parentSessionId: 'child' })).rejects.toThrow(
      'Only the parent session can drive this session.',
    );
    await expect(hub.sessionService.steer!('missing', 'hello')).rejects.toThrow('The session is not live.');
    expect(steer).toHaveBeenCalledTimes(2);
  });

  it('keeps human work live on guarded release and unregisters idle hosts without yielding', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    let pendingHuman = false;
    const session = host().host;
    const runIfIdle = vi.fn(async (action: () => void) => {
      if (pendingHuman) return false;
      action();
      expect(hub.session('one')).toBeUndefined();
      return true;
    });
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: {
        ...session,
        readExecutionState: async () => ({ isIdle: true, hasPendingMessages: false }),
        runIfIdle,
      },
    });
    await hub.sessionService.readExecutionState!('one');
    pendingHuman = true;
    await hub.sessionService.release!('one', { onlyIfIdle: true });
    expect(hub.session('one')).toBeDefined();
    expect(closeSession).not.toHaveBeenCalled();
    pendingHuman = false;
    await hub.sessionService.release!('one', { onlyIfIdle: true });
    expect(closeSession).toHaveBeenCalledExactlyOnceWith('one', { keepDormant: true, reason: 'released' });
  });

  it('leaves an unsupported host live on guarded release', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    await hub.sessionService.release!('one', { onlyIfIdle: true });
    expect(hub.session('one')).toBeDefined();
    expect(closeSession).not.toHaveBeenCalled();
    await hub.sessionService.release!('one');
    expect(closeSession).toHaveBeenCalledExactlyOnceWith('one', { keepDormant: true, reason: 'released' });
  });

  it('releases a child to dormant only for its parent', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    hub.register({ id: 'parent', name: 'Parent', cwd: '/repo', createdAt: 'now', host: host().host });
    hub.register({
      id: 'child',
      name: 'Child',
      cwd: '/repo',
      createdAt: 'now',
      parentSessionId: 'parent',
      host: host().host,
    });
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));

    await expect(hub.sessionService.release!('parent', { parentSessionId: 'child' })).rejects.toThrow(
      'Only the parent session can drive this session.',
    );
    await hub.sessionService.release!('child', { parentSessionId: 'parent' });

    expect(closeSession).toHaveBeenCalledExactlyOnceWith('child', { keepDormant: true, reason: 'released' });
    expect(hub.session('child')).toBeUndefined();
    expect(events).toContainEqual({ kind: 'removed', sessionId: 'child', dormant: true });
  });

  it('bounds joining stops without failing or duplicating a slow sweep', async () => {
    vi.useFakeTimers();
    const closeSession = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 4_500)));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      waitForSessionShutdown: async (_id, cleanup, origin) => {
        if (origin === 'sweep') return cleanup;
        await Promise.race([
          cleanup,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stop deadline')), 2_000)),
        ]);
      },
    });
    try {
      const runtime = {
        ...host().host,
        runIfIdle: async (action: () => void) => {
          action();
          return true;
        },
      };
      hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: runtime });
      const sweep = hub.dehydrateIfIdle!('one', 'sweep');
      const stop = expect(hub.closeSession('one')).rejects.toThrow('stop deadline');
      const closing = expect(hub.close()).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.all([stop, closing]);
      expect(hub.lifecycle.snapshot('one')?.state).toBe('stopping');
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await sweep).toBe(true);
      expect(hub.lifecycle.snapshot('one')?.state).toBe('dormant');
      expect(closeSession).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires assistant sweep permission through the final unregister fence', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    let authorized = true;
    let revoke = true;
    const permission = () => authorized;
    hub.register({
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      bot: {},
      host: {
        ...host().host,
        runIfIdle: async (action: () => void) => {
          if (revoke) authorized = false;
          action();
          return true;
        },
      },
    });
    try {
      expect(await hub.dehydrateIfIdle!('one', 'sweep')).toBe(false);
      expect(await hub.dehydrateIfIdle!('one', 'autostop', permission)).toBe(false);
      expect(await hub.dehydrateIfIdle!('one', 'sweep', permission)).toBe(false);
      expect(authorized).toBe(false);
      expect(closeSession).not.toHaveBeenCalled();
      revoke = false;
      authorized = true;
      expect(await hub.dehydrateIfIdle!('one', 'sweep', permission)).toBe(true);
      expect(closeSession).toHaveBeenCalledOnce();
    } finally {
      await hub.close();
    }
  });
  it('ignores old viewer releases and does not delay autostop', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    const register = () =>
      hub.register({
        id: 'one',
        name: 'One',
        cwd: '/repo',
        createdAt: 'now',
        host: {
          ...host().host,
          runIfIdle: async (action: () => void) => {
            action();
            return true;
          },
        },
      });
    register();
    const stale = hub.acquireSessionHold!('one', 'viewer');
    await hub.closeSession('one', { keepDormant: true });
    register();
    const request = hub.acquireSessionHold!('one');
    stale();
    expect(hub.sessionHoldCount!('one')).toBe(1);
    request();
    expect(await hub.dehydrateIfIdle!('one', 'sweep')).toBe(true);
    register();
    hub.acquireSessionHold!('one', 'viewer')();
    expect(await hub.dehydrateIfIdle!('one', 'autostop')).toBe(true);
    await hub.close();
  });

  it('protects the last viewer across repeated disconnects and the final sweep check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    const view = () => hub.acquireSessionHold!('one', 'viewer');
    const sweep = () => hub.dehydrateIfIdle!('one', 'sweep');
    let reconnect = true;
    const runIfIdle = vi.fn(async (action: () => void) => {
      if (reconnect) view()();
      reconnect = false;
      action();
      return true;
    });
    const runtime = { ...host().host, runIfIdle };
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: runtime });
    try {
      const first = view();
      const last = view();
      first();
      first();
      vi.advanceTimersByTime(600_000);
      expect(await sweep()).toBe(false);
      last();
      vi.advanceTimersByTime(1);
      expect(await sweep()).toBe(false);
      expect(runIfIdle).not.toHaveBeenCalled();
      view()();
      vi.advanceTimersByTime(59_999);
      expect(await sweep()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(await sweep()).toBe(false);
      expect(runIfIdle).toHaveBeenCalledOnce();
      expect(hub.session('one')?.host).toBe(runtime);
      expect(closeSession).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      hub.acquireSessionHold!('one')();
      expect(await sweep()).toBe(true);
      expect(await sweep()).toBe(false);
      expect(closeSession).toHaveBeenCalledOnce();
      expect(hub.lifecycle.snapshot('one')?.state).toBe('dormant');
    } finally {
      vi.useRealTimers();
      await hub.close();
    }
  });

  it('dehydrates an idle session to dormant only without a hold, approval or live child', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    const runIfIdle = vi.fn(async (action: () => void) => {
      action();
      return true;
    });
    const idleHost = (id: string, parentSessionId?: string) =>
      hub.register({
        id,
        name: id,
        cwd: '/repo',
        createdAt: 'now',
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
        host: { ...host().host, runIfIdle },
      });
    idleHost('one');
    idleHost('parent');
    idleHost('child', 'parent');
    const events: unknown[] = [];
    hub.onEvent((event) => events.push(event));

    const release = hub.acquireSessionHold!('one');
    expect(await hub.dehydrateIfIdle!('one')).toBe(false);
    release();
    expect(await hub.dehydrateIfIdle!('parent')).toBe(false);
    expect(await hub.dehydrateIfIdle!('one')).toBe(true);

    expect(closeSession).toHaveBeenCalledExactlyOnceWith('one', { keepDormant: true, reason: 'released' });
    expect(events).toContainEqual({ kind: 'removed', sessionId: 'one', dormant: true });
  });

  it('allows dehydrateIfIdle only for verified durable pending approvals and fails closed on unknown, downgraded, awaitingInput, or busy turns', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    let busy = false;
    let beforeIdleCheck: (() => void) | undefined;
    const runIfIdle = vi.fn(async (action: () => void) => {
      if (busy) return false;
      beforeIdleCheck?.();
      action();
      return true;
    });
    const register = (id: string, awaitingInput?: boolean) =>
      hub.register({
        id,
        name: id,
        cwd: '/repo',
        createdAt: 'now',
        ...(awaitingInput === undefined ? {} : { awaitingInput }),
        host: { ...host().host, runIfIdle },
      });
    register('unknown');
    register('durable');
    register('downgraded');
    register('awaiting', true);
    register('busy');

    hub.setSessionPendingApprovals!('unknown', 1);
    expect(hub.sessionPendingApprovalsDurable!('unknown')).toBe(false);
    expect(await hub.dehydrateIfIdle!('unknown', 'sweep')).toBe(false);

    hub.setSessionPendingApprovals!('awaiting', 1, { durableDormancy: true });
    expect(await hub.dehydrateIfIdle!('awaiting', 'sweep')).toBe(false);

    hub.setSessionPendingApprovals!('busy', 1, { durableDormancy: true });
    busy = true;
    expect(await hub.dehydrateIfIdle!('busy', 'sweep')).toBe(false);
    busy = false;

    // Same pending count downgraded to non-durable before runIfIdle callback commits closes the fence.
    hub.setSessionPendingApprovals!('downgraded', 1, { durableDormancy: true });
    beforeIdleCheck = () => hub.setSessionPendingApprovals!('downgraded', 1, { durableDormancy: false });
    expect(await hub.dehydrateIfIdle!('downgraded', 'sweep')).toBe(false);
    expect(hub.sessionPendingApprovalsDurable!('downgraded')).toBe(false);
    beforeIdleCheck = undefined;

    hub.setSessionPendingApprovals!('durable', 1, { durableDormancy: true });
    expect(hub.sessionPendingApprovalsDurable!('durable')).toBe(true);
    expect(await hub.dehydrateIfIdle!('durable', 'sweep')).toBe(true);
    expect(closeSession).toHaveBeenCalledExactlyOnceWith('durable', { keepDormant: true, reason: 'released' });

    hub.setSessionPendingApprovals!('unknown', 0);
    expect(hub.sessionPendingApprovalsDurable!('unknown')).toBe(false);
  });
});

describe('bounded Home read', () => {
  it('bounds pages and projector records, and rejects malformed projection strings', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
    });
    hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host().host });
    const entity = (id: string) => ({
      id,
      sessionId: 'one',
      kind: 'paused' as const,
      title: 'Paused',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    hub.registerChannel({
      frameType: 'valid',
      start: () => ({
        payloadFor: () => undefined,
        homeFor: () => ({
          coverage: 'ready',
          entities: Array.from({ length: 60 }, (_, index) => entity(String(index))),
        }),
        close: () => undefined,
      }),
    });
    hub.registerChannel({
      frameType: 'oversize',
      start: () => ({
        payloadFor: () => undefined,
        homeFor: () => ({
          coverage: 'ready',
          entities: Array.from({ length: 1001 }, (_, index) => entity(String(index))),
        }),
        close: () => undefined,
      }),
    });
    hub.registerChannel({
      frameType: 'malformed',
      start: () => ({
        payloadFor: () => undefined,
        homeFor: () => ({ coverage: 'ready', entities: [{ ...entity('bad'), title: 'x'.repeat(161) }] }),
        close: () => undefined,
      }),
    });
    const result = await hub.readHome!({ limit: 9999 }, () => true);
    expect(result.items).toHaveLength(50);
    expect(result.total).toBe(60);
    expect(result.nextOffset).toBe(50);
    expect(result.sources).toMatchObject([
      { source: 'valid', coverage: 'ready', counts: { paused: 60 } },
      { source: 'oversize', coverage: 'partial' },
      { source: 'malformed', coverage: 'partial' },
    ]);
    await expect(hub.readHome!({ source: 'x'.repeat(129) }, () => true)).rejects.toThrow('Invalid Home request');
    await hub.close();
  });
  it.each(['enabled', 'disabled'])('authorizes origins and all references with projection cache %s', async (cache) => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      disableHomeProjectionCache: cache === 'disabled',
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
    });
    for (const [id, workspaceId] of [
      ['one', 'a'],
      ['two', 'a'],
      ['secret', 'a'],
      ['other', 'b'],
    ])
      hub.register({ id, workspaceId, name: id, cwd: '/repo', createdAt: 'now', host: host().host });
    const entity = (id: string, sessionId = 'one', relatedSessionIds?: string[]) => ({
      id,
      sessionId,
      relatedSessionIds,
      kind: 'decision' as const,
      title: id,
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const projector = vi.fn((scope: { sessionId: string }) => ({
      coverage: 'ready' as const,
      entities:
        scope.sessionId === 'one'
          ? [
              entity('shared'),
              entity('hidden', 'secret'),
              entity('related', 'one', ['secret']),
              entity('unknown', 'missing'),
              entity('cross', 'other'),
              entity('next'),
              { ...entity('working'), kind: 'running' as const },
            ]
          : [entity('shared')],
    }));
    hub.registerChannel({
      frameType: 'tasks',
      start: () => ({
        payloadFor: () => {
          throw new Error('No transcript');
        },
        homeFor: projector,
        close: () => undefined,
      }),
    });
    hub.registerChannel({
      frameType: 'throws',
      start: () => ({
        payloadFor: () => undefined,
        homeFor: () => {
          throw new Error('Broken projector');
        },
        close: () => undefined,
      }),
    });
    projector.mockClear();
    const snapshot = await hub.readHome!({ workspaceId: 'a', limit: 1 }, (id) => id !== 'secret');
    expect(projector.mock.calls.map(([scope]) => scope.sessionId)).toEqual(cache === 'enabled' ? [] : ['one', 'two']);
    expect(snapshot.counts).toMatchObject({ decision: 2, running: 1 });
    expect(snapshot.total).toBe(2);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.nextOffset).toBe(1);
    expect(snapshot.items[0]).not.toHaveProperty('relatedSessionIds');
    expect(snapshot.sources).toMatchObject([
      { source: 'tasks', workspaceId: 'a', coverage: 'partial' },
      { source: 'throws', workspaceId: 'a', coverage: 'partial' },
    ]);
    const next = await hub.readHome!(
      { workspaceId: 'a', offset: 1, limit: 1, source: 'tasks' },
      (id) => id !== 'secret',
    );
    const scoped = await hub.readHome!({ workspaceId: 'a', limit: 1, source: 'tasks' }, (id) => id !== 'secret', true);
    expect(scoped.counts).toMatchObject({ decision: 0, running: 1 });
    expect(scoped.total).toBe(0);
    expect(scoped.nextOffset).toBeUndefined();
    expect(scoped.sources).toMatchObject([{ source: 'tasks', coverage: 'ready' }]);
    expect(next.items[0].id).not.toBe(snapshot.items[0].id);
    expect(next.nextOffset).toBeUndefined();
    await hub.close();
  });
  it('selects duplicates chronologically and prioritizes asks before recent failures', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
    });
    for (const id of ['one', 'two']) hub.register({ id, name: id, cwd: '/repo', createdAt: 'now', host: host().host });
    hub.registerChannel({
      frameType: 'runs',
      start: () => ({
        payloadFor: () => undefined,
        close: () => undefined,
        homeFor: (scope) => ({
          coverage: 'ready',
          entities: [
            {
              id: 'shared',
              kind: 'failure',
              sessionId: 'one',
              title: scope.sessionId,
              updatedAt: scope.sessionId === 'one' ? '2026-01-01T01:00:00+02:00' : '2026-01-01T00:30:00Z',
            },
            { id: 'ask', kind: 'decision', sessionId: 'one', title: 'Question', updatedAt: '2025-01-01T00:00:00Z' },
          ],
        }),
      }),
    });
    const result = await hub.readHome!({}, () => true);
    expect(result.items.map((item) => [item.id, item.title])).toEqual([
      ['ask', 'Question'],
      ['shared', 'two'],
    ]);
    await hub.close();
  });

  it('routes saved contacts through current policy without creating endpoints or waking them', async () => {
    const reviveSession = vi.fn();
    const dormant = [
      { sessionId: 'lead', name: 'Lead', workspaceId: 'w', sessionProvenance: 'lead' },
      { sessionId: 'peer', name: 'Peer', workspaceId: 'w', groups: ['ops'] },
      { sessionId: 'closed', name: 'Child', workspaceId: 'w', parentSessionId: 'me', groups: ['ops'] },
      { sessionId: 'other', name: 'Other', workspaceId: 'w' },
      { sessionId: 'remote', name: 'Remote', workspaceId: 'sandbox', groups: ['ops'] },
    ];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      dormantSessions: () => dormant,
      reviveSession,
      communicationPolicy: ({ source, target, mentioned }) =>
        mentioned === true ||
        source.sessionProvenance === 'lead' ||
        target.sessionProvenance === 'lead' ||
        !!source.groups?.some((group) => target.groups?.includes(group)),
      coordinationPolicy: ({ target }) => target.sessionProvenance === 'lead',
    });
    try {
      hub.registerWorkspace({ id: 'w', root: '/repo', name: 'Repo' });
      hub.registerWorkspace({ id: 'sandbox', root: '/other', name: 'Other', sandbox: 'isolated' });
      hub.register({
        id: 'me',
        workspaceId: 'w',
        name: 'Me',
        cwd: '/repo',
        createdAt: 'now',
        groups: ['ops'],
        host: host().host,
      });
      const comm = hub.sessionService.bindCommunication!('me');
      comm.onPeerReady(() => undefined);
      expect(comm.listPeers!()).toEqual([
        expect.objectContaining({ sessionId: 'lead', state: 'dormant', coordinator: true }),
        expect.objectContaining({ sessionId: 'peer', state: 'dormant', groupOnly: true }),
      ]);
      expect(comm.readPeerGraph!().peers.find((p) => p.sessionId === 'lead')).toMatchObject({
        state: 'dormant',
        capabilities: { configured: [] },
      });
      expect(hub.sessionService.canCommunicate!('me', 'lead')).toBe(true);
      expect(hub.sessionService.canCommunicate!('lead', 'me')).toBe(false);
      expect(comm.publish('lead', 'live-event', {})).toBe(false);
      dormant[1]!.groups = [];
      expect(comm.describePeer!('peer')).toBeUndefined();
      hub.grantMentionedSessions!('me', '@session:other');
      expect(comm.describePeer!('other')).toMatchObject({ state: 'dormant' });
      hub.sessionService.mentions!.expire('me');
      expect(comm.describePeer!('other')).toBeUndefined();
      hub.register({
        id: 'lead',
        workspaceId: 'w',
        name: 'Replacement',
        cwd: '/repo',
        createdAt: 'now',
        host: host().host,
      });
      expect(comm.describePeer!('lead')).toBeUndefined();
      await hub.closeSession('lead');
      // Removal drops the saved identity too. The lifecycle does not retain tombstones.
      dormant.shift();
      hub.notifySessionRemoved('lead');
      expect(comm.describePeer!('lead')).toBeUndefined();
      expect(hub.sessionService.canCommunicate!('me', 'lead')).toBe(false);
      expect(reviveSession).not.toHaveBeenCalled();
    } finally {
      await hub.close();
    }
  });

  it('projects self.groups, live peer sharedGroups/phase/groupOnly, and fail-closed listStoppedGroupPeers', async () => {
    const dormant: { sessionId: string; name: string; workspaceId: string; groups?: readonly string[] }[] = [
      { sessionId: 'stopped-shared', name: 'Stopped Shared', workspaceId: 'w', groups: [' ops ', 'alpha'] },
      { sessionId: 'stopped-wrong-case', name: 'Stopped Wrong Case', workspaceId: 'w', groups: ['Ops'] },
      { sessionId: 'stopped-no-groups', name: 'Stopped Legacy', workspaceId: 'w' },
      { sessionId: 'stopped-other', name: 'Stopped Other', workspaceId: 'w', groups: ['beta'] },
    ];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      dormantSessions: () => dormant,
      communicationPolicy: ({ source, target, mentioned }) => {
        if (source.id === target.id) return false;
        if (source.parentSessionId === target.id || target.parentSessionId === source.id) return true;
        if (mentioned === true) return true;
        const sourceGroups = source.groups ?? [];
        const targetGroups = target.groups ?? [];
        return sourceGroups.some((g) => targetGroups.includes(g));
      },
    });
    try {
      hub.register({
        id: 'solo',
        name: 'Solo',
        cwd: '/repo',
        createdAt: 'now',
        groups: ['solo-team'],
        host: host().host,
      });
      hub.register({
        id: 'a',
        name: 'Alpha',
        cwd: '/repo',
        createdAt: 'now',
        groups: ['ops'],
        host: host().host,
      });
      hub.register({
        id: 'b',
        name: 'Beta',
        cwd: '/repo',
        createdAt: 'now',
        groups: ['ops'],
        host: host().host,
      });
      hub.register({
        id: 'child',
        name: 'Child',
        cwd: '/repo',
        createdAt: 'now',
        parentSessionId: 'a',
        groups: ['ops'],
        host: host().host,
      });

      const soloComm = hub.sessionService.bindCommunication!('solo');
      const aComm = hub.sessionService.bindCommunication!('a');
      const bComm = hub.sessionService.bindCommunication!('b');
      const childComm = hub.sessionService.bindCommunication!('child');
      soloComm.onPeerReady(() => undefined);
      aComm.onPeerReady(() => undefined);
      bComm.onPeerReady(() => undefined);
      childComm.onPeerReady(() => undefined);

      // Solitary member sees its own groups in readPeerGraph().
      const soloGraph = soloComm.readPeerGraph!();
      expect(soloGraph.peers).toHaveLength(1);
      expect(soloGraph.peers[0]).toMatchObject({ sessionId: 'solo', self: true, groups: ['solo-team'] });

      // Live peer shows sharedGroups and accurate groupOnly (true for group-only, absent for parent/child).
      const bDesc = aComm.describePeer!('b');
      expect(bDesc?.sharedGroups).toEqual(['ops']);
      expect(bDesc?.groupOnly).toBe(true);
      const childDesc = aComm.describePeer!('child');
      expect(childDesc?.sharedGroups).toEqual(['ops']);
      expect(childDesc?.groupOnly).toBeUndefined();

      const aGraph = aComm.readPeerGraph!();
      expect(aGraph.peers.find((p) => p.self)).toMatchObject({ sessionId: 'a', groups: ['ops'] });
      expect(aGraph.peers.find((p) => p.sessionId === 'b')).toMatchObject({
        sessionId: 'b',
        sharedGroups: ['ops'],
      });

      // listStoppedGroupPeers returns only dormant sessions with owner-persisted shared groups, failing closed when groups omitted.
      expect(aComm.listStoppedGroupPeers!()).toEqual([
        { sessionId: 'stopped-shared', name: 'Stopped Shared', sharedGroups: ['ops'] },
      ]);
      expect(soloComm.listStoppedGroupPeers!()).toEqual([]);
    } finally {
      await hub.close();
    }
  });

  it('tracks member status with lazy expiry, self/peer phase projection, no hub event, and unconditional unregister cleanup', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-06T00:00:00.000Z'));
      const hub = createHeadlessHub({
        platform: createNodePlatform(),
        manager: { closeSession: vi.fn(async () => undefined) } as never,
        communicationPolicy: ({ source, target }) => {
          if (source.id === target.id) return false;
          const a = source.groups ?? [];
          const b = target.groups ?? [];
          return a.some((g) => b.includes(g));
        },
      });
      const events: unknown[] = [];
      hub.onEvent((event) => events.push(event));
      try {
        hub.register({
          id: 'coord',
          name: 'Coord',
          cwd: '/repo',
          createdAt: 'now',
          groups: ['ops'],
          phase: 'turn',
          awaitingInput: true,
          host: host().host,
        });
        hub.register({
          id: 'worker',
          name: 'Worker',
          cwd: '/repo',
          createdAt: 'now',
          groups: ['ops'],
          phase: 'idle',
          host: host().host,
        });
        hub.register({
          id: 'outsider',
          name: 'Outsider',
          cwd: '/repo',
          createdAt: 'now',
          groups: ['other'],
          host: host().host,
        });
        const coordComm = hub.sessionService.bindCommunication!('coord');
        const workerComm = hub.sessionService.bindCommunication!('worker');
        const outsiderComm = hub.sessionService.bindCommunication!('outsider');
        coordComm.onPeerReady(() => undefined);
        workerComm.onPeerReady(() => undefined);
        outsiderComm.onPeerReady(() => undefined);
        events.length = 0;

        // Set status: normalized, detached, emits no hub event.
        const set = hub.setSessionStatus!('worker', { busy: true, text: '  Reviewing\nbilling retries  ' });
        expect(set).toEqual({
          busy: true,
          text: 'Reviewing billing retries',
          expiresAt: '2026-12-06T04:00:00.000Z',
        });
        expect(events).toEqual([]);

        // Self entry carries structured phase and awaitingInput; peer carries phase and status.
        const graph = coordComm.readPeerGraph!();
        expect(graph.peers.find((p) => p.self)).toMatchObject({
          sessionId: 'coord',
          self: true,
          phase: 'turn',
          awaitingInput: true,
        });
        expect(graph.peers.find((p) => p.sessionId === 'worker')).toMatchObject({
          sessionId: 'worker',
          phase: 'idle',
          status: set,
        });
        expect(coordComm.describePeer!('worker')?.status).toEqual(set);
        // Unreachable peer sees nothing.
        expect(outsiderComm.describePeer!('worker')).toBeUndefined();
        expect(outsiderComm.readPeerGraph!().peers.find((p) => p.sessionId === 'worker')).toBeUndefined();

        // Replace restamps expiry and replaces whole status (busy: false omits busy).
        vi.advanceTimersByTime(60_000);
        const replaced = hub.setSessionStatus!('worker', { busy: false, text: 'Standing by' });
        expect(replaced).toEqual({
          text: 'Standing by',
          expiresAt: '2026-12-06T04:01:00.000Z',
        });
        expect(coordComm.describePeer!('worker')?.status).toEqual(replaced);

        // Expiry on read drops the status lazily.
        vi.advanceTimersByTime(4 * 60 * 60 * 1000);
        expect(coordComm.describePeer!('worker')?.status).toBeUndefined();
        expect(coordComm.readPeerGraph!().peers.find((p) => p.sessionId === 'worker')?.status).toBeUndefined();

        // Explicit clear removes status.
        hub.setSessionStatus!('worker', { busy: true });
        expect(coordComm.describePeer!('worker')?.status?.busy).toBe(true);
        expect(hub.setSessionStatus!('worker', undefined)).toBeUndefined();
        expect(coordComm.describePeer!('worker')?.status).toBeUndefined();
        expect(events).toEqual([]);

        // Dormant release (keepDormant: true) removes map entry so re-register starts clean.
        hub.setSessionStatus!('worker', { busy: true, text: 'Before dormant' });
        await hub.closeSession('worker', { keepDormant: true });
        hub.register({
          id: 'worker',
          name: 'Worker',
          cwd: '/repo',
          createdAt: 'now',
          groups: ['ops'],
          host: host().host,
        });
        const revivedComm = hub.sessionService.bindCommunication!('worker');
        revivedComm.onPeerReady(() => undefined);
        expect(coordComm.describePeer!('worker')?.status).toBeUndefined();

        // Full close also removes map entry.
        hub.setSessionStatus!('worker', { busy: true, text: 'Before close' });
        await hub.closeSession('worker');
        hub.register({
          id: 'worker',
          name: 'Worker',
          cwd: '/repo',
          createdAt: 'now',
          groups: ['ops'],
          host: host().host,
        });
        const reopenedComm = hub.sessionService.bindCommunication!('worker');
        reopenedComm.onPeerReady(() => undefined);
        expect(coordComm.describePeer!('worker')?.status).toBeUndefined();
      } finally {
        await hub.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles tri-state resolveSessionProfileIdentity, ownerKey takeover prevention, and refreshSessionProfiles', async () => {
    const session = host();
    let selectionListener: SelectionListener | undefined;
    const png1 = `data:image/png;base64,${Buffer.from('avatar-one').toString('base64')}`;
    const png2 = `data:image/png;base64,${Buffer.from('avatar-two').toString('base64')}`;
    const png3 = `data:image/png;base64,${Buffer.from('avatar-three').toString('base64')}`;

    const ownerIdentity = {
      name: 'agent-1',
      origin: 'plugin' as const,
      sourceId: 'unsendbox',
      sourceRoot: 'a1',
      bindingKey: 'b1',
    };
    const ownerKey = profileOwnerKey(ownerIdentity)!;
    const otherOwnerKey = profileOwnerKey({
      name: 'agent-1',
      origin: 'plugin' as const,
      sourceId: 'unsendbox',
      sourceRoot: 'other',
      bindingKey: 'b2',
    })!;

    let modeCalls: string[] = [];
    let nextOutcome:
      | { kind: 'resolved'; identity: { displayName?: string; icon?: string; ownerKey?: string } }
      | { kind: 'indeterminate' }
      | { kind: 'withdrawn' } = {
      kind: 'resolved',
      identity: { displayName: 'Agent One', icon: png1, ownerKey },
    };

    const resolveSessionProfileIdentity = vi.fn(async (input: { mode: string; passCache?: Map<string, unknown> }) => {
      modeCalls.push(input.mode);
      if (input.passCache) {
        input.passCache.set('seen', ((input.passCache.get('seen') as number | undefined) ?? 0) + 1);
      }
      return nextOutcome;
    });

    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      resolveSessionProfileIdentity,
    });
    hub.registerWorkspace({ id: 'ws', root: '/workspace-root' });
    const comm = hub.sessionService.bindCommunication!('s1');
    const upserts: Array<{ name?: string; displayName?: string; iconVersion?: string } | undefined> = [];
    hub.onEvent((event) => {
      if (event.kind === 'upsert' && event.session.id === 's1') upserts.push(event.session.profile);
    });

    hub.register({
      id: 's1',
      workspaceId: 'ws',
      name: 'S1',
      cwd: '/workspace-root/sub',
      createdAt: 'now',
      host: {
        ...session.host,
        onSelection: (listener) => {
          selectionListener = listener;
          listener(selected('agent-1'));
          return () => {
            selectionListener = undefined;
          };
        },
      },
    });

    expect(hub.session('s1')?.profile).toEqual({ name: 'agent-1' });
    await vi.waitFor(() => {
      expect(hub.session('s1')?.profile?.displayName).toBe('Agent One');
    });
    const initialIconVersion = hub.session('s1')?.profile?.iconVersion;
    expect(initialIconVersion).toMatch(/^[0-9a-f]{12}$/u);
    expect(hub.sessionAvatar('s1')?.bytes).toEqual(new TextEncoder().encode('avatar-one'));

    // Bind authoritative owner via setPeerProfile.
    nextOutcome = {
      kind: 'resolved',
      identity: { displayName: 'Agent One', icon: png1, ownerKey },
    };
    await comm.setPeerProfile!({
      catalogKey: 'plugin:unsendbox:a1',
      label: 'Agent One',
      identity: ownerIdentity,
      capabilities: [],
    });
    await vi.waitFor(() => {
      expect(modeCalls).toContain('authoritative-rebind');
    });

    // Indeterminate on refresh preserves existing avatar.
    nextOutcome = { kind: 'indeterminate' };
    await hub.refreshSessionProfiles!();
    expect(hub.session('s1')?.profile?.iconVersion).toBe(initialIconVersion);
    expect(hub.sessionAvatar('s1')?.bytes).toEqual(new TextEncoder().encode('avatar-one'));

    // Refresh returning a different ownerKey is rejected (no takeover).
    nextOutcome = {
      kind: 'resolved',
      identity: { displayName: 'Hijacker', icon: png3, ownerKey: otherOwnerKey },
    };
    await hub.refreshSessionProfiles!();
    expect(hub.session('s1')?.profile?.displayName).toBe('Agent One');
    expect(hub.session('s1')?.profile?.iconVersion).toBe(initialIconVersion);

    // Refresh returning matching ownerKey updates avatar and iconVersion.
    nextOutcome = {
      kind: 'resolved',
      identity: { displayName: 'Agent One Updated', icon: png2, ownerKey },
    };
    await hub.refreshSessionProfiles!();
    expect(hub.session('s1')?.profile?.displayName).toBe('Agent One Updated');
    expect(hub.session('s1')?.profile?.iconVersion).not.toBe(initialIconVersion);
    expect(hub.sessionAvatar('s1')?.bytes).toEqual(new TextEncoder().encode('avatar-two'));

    // Withdrawn clears avatar and displayName while keeping profile name.
    nextOutcome = { kind: 'withdrawn' };
    await hub.refreshSessionProfiles!();
    expect(hub.session('s1')?.profile).toEqual({ name: 'agent-1' });
    expect(hub.sessionAvatar('s1')).toBeUndefined();

    // Selecting undefined clears profile completely.
    selectionListener?.(selected());
    expect(hub.session('s1')?.profile).toBeUndefined();
    await hub.close();
  });

  it('publishes profiles only after durable writes and retries rejected clears', async () => {
    let release!: (result: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const persist = vi.fn(() => pending);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      onAppliedProfileChanged: persist,
    });
    const comm = hub.sessionService.bindCommunication!('s2');
    const identity = { name: 'agent', origin: 'plugin' as const, sourceId: 'test' };
    const write = comm.setPeerProfile!({ catalogKey: 'key', label: 'Agent', identity, capabilities: [] });
    expect(hub.appliedProfileState!('s2')).toEqual({ explicitClear: false });
    persist.mockRejectedValueOnce(new Error('write failed'));
    const clear = comm.setPeerProfile!(undefined, { persistClear: true });
    expect(persist).toHaveBeenCalledTimes(1);
    release(true);
    await write;
    await expect(clear).rejects.toThrow('write failed');
    expect(hub.appliedProfileState!('s2')).toEqual({ appliedProfile: identity, explicitClear: false });
    await comm.setPeerProfile!(undefined, { persistClear: true });
    expect(hub.appliedProfileState!('s2')).toEqual({ explicitClear: true });
    await hub.close();
  });

  it('tracks durable appliedProfile persistence, retry after false return, and explicit clears', async () => {
    let persistResult: boolean | void = false;
    const onAppliedProfileChanged = vi.fn(() => persistResult);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      onAppliedProfileChanged,
    });
    const comm = hub.sessionService.bindCommunication!('s2');
    const identity = {
      name: 'agent-1',
      origin: 'plugin' as const,
      sourceId: 'unsendbox',
      sourceRoot: 'a1',
      bindingKey: 'b1',
    };

    // Initial persist returns false -> not marked persisted; retry on same identity still calls callback.
    await comm.setPeerProfile!({
      catalogKey: 'k1',
      label: 'Agent One',
      identity,
      capabilities: [],
    });
    expect(onAppliedProfileChanged).toHaveBeenCalledTimes(1);
    expect(hub.appliedProfileState!('s2')).toEqual({ appliedProfile: identity, explicitClear: false });

    // markAppliedProfilePersisted acknowledges external persistence; identical setPeerProfile does not re-persist.
    hub.markAppliedProfilePersisted!('s2', identity);
    persistResult = true;
    await comm.setPeerProfile!({
      catalogKey: 'k1',
      label: 'Agent One',
      identity,
      capabilities: [],
    });
    expect(onAppliedProfileChanged).toHaveBeenCalledTimes(1);

    // Transient clear without persistClear does not persist clear.
    await comm.setPeerProfile!(undefined);
    expect(onAppliedProfileChanged).toHaveBeenCalledTimes(1);
    expect(hub.appliedProfileState!('s2')).toEqual({ explicitClear: false });

    // Explicit clear persists clear even after transient undefined.
    await comm.setPeerProfile!(undefined, { persistClear: true });
    expect(onAppliedProfileChanged).toHaveBeenCalledTimes(2);
    expect(onAppliedProfileChanged).toHaveBeenLastCalledWith('s2', undefined);
    expect(hub.appliedProfileState!('s2')).toEqual({ explicitClear: true });
    await hub.close();
  });

  it('bounds a mixed creation flood, shares preparation slots and drains across workspaces', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {
        create: async ({ sessionId }: HeadlessSessionHostOptions) => {
          started.push(sessionId);
          await blocked;
          return host().host;
        },
        closeSession: async () => undefined,
      } as never,
    });
    const open = (id: string, workspaceId = 'busy') => {
      const attempt = hub.lifecycle.begin(id, 'create');
      return hub.withCreationPermit(attempt, workspaceId, undefined, attempt.signal, () =>
        hub.create({ sessionId: id, sessionName: id, cwd: '/repo', workspaceId } as never, attempt),
      );
    };
    const flood = Array.from({ length: 35 }, (_, i) => open(String(i)));
    flood.push(hub.create({ sessionId: 'other', sessionName: 'other', cwd: '/else', workspaceId: 'other' } as never));
    await vi.waitFor(() => expect(started).toHaveLength(4));
    await expect(hub.create({ sessionId: 'overflow', cwd: '/repo' } as never)).rejects.toThrow('queue is full');
    release();
    await Promise.all(flood);
    expect(started).toHaveLength(36);
    expect(started.indexOf('other')).toBeLessThan(12);
    await hub.close();
  });

  it('counts yielded parents until nested startup unwinds and restores capacity after failure', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const chain = (prefix: string, depth: number, parent?: string): Promise<void> => {
      const id = `${prefix}-${depth}`;
      const attempt = hub.lifecycle.begin(id, 'create');
      return hub.withCreationPermit(attempt, 'ws', parent, attempt.signal, async () => {
        if (depth > 1) await chain(prefix, depth - 1, id);
      });
    };
    await expect(chain('overflow', 37)).rejects.toThrow('queue is full');
    await chain('retry', 36);
    await hub.close();
  });

  it('yields admission for nested child startup and aborts queued work on disposal', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const run = (id: string, parent: string | undefined, work: () => Promise<void>) => {
      const attempt = hub.lifecycle.begin(id, 'create');
      return hub.withCreationPermit(attempt, 'ws', parent, attempt.signal, work);
    };
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = vi.fn(() => blocked);
    const active = ['a', 'b', 'c', 'parent'].map((id) => run(id, undefined, hold));
    await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(4));
    await run('child', 'parent', async () => undefined);
    active.push(run('another', undefined, hold));
    await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(5));
    const queued = vi.fn(async () => undefined);
    const aborted = expect(run('queued', undefined, queued)).rejects.toThrow();
    const closing = hub.close();
    await aborted;
    expect(queued).not.toHaveBeenCalled();
    release();
    await Promise.all([...active, closing]);
  });

  it('shares four watcher slots across profile and session work and drains one trailing revision', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const caches = new Set<Map<string, unknown>>();
    let calls = 0;
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: async () => undefined } as never,
      resolveSessionProfileIdentity: async ({ mode, passCache }) => {
        if (mode === 'refresh' && passCache) {
          calls++;
          caches.add(passCache);
          await blocked;
        }
        return { kind: 'resolved', identity: { displayName: 'Shared' } };
      },
    });
    for (let i = 0; i < 32; i++) {
      hub.register({
        id: String(i),
        name: String(i),
        cwd: '/repo',
        createdAt: 'now',
        host: {
          ...host().host,
          onSelection(listener) {
            listener(selected('agent'));
            return () => undefined;
          },
        },
      });
    }
    const settings = hub.withWatcherPermit(() => blocked);
    const first = hub.refreshSessionProfiles!();
    await vi.waitFor(() => expect(calls).toBe(3));
    for (let i = 0; i < 100; i++) expect(hub.refreshSessionProfiles!()).toBe(first);
    release();
    await Promise.all([first, settings]);
    expect(caches.size).toBe(2);
    expect(calls).toBe(64);
    await hub.close();
  });

  it('coalesces concurrent refreshSessionProfiles passes and shares passCache within a pass', async () => {
    const s1 = host();
    const s2 = host();
    const seenCaches = new Set<Map<string, unknown>>();
    let resolveFirstPass!: () => void;
    let firstPassCalls = 0;
    const resolveSessionProfileIdentity = vi.fn(async (input: { mode: string; passCache?: Map<string, unknown> }) => {
      if (input.mode === 'refresh' && input.passCache) {
        seenCaches.add(input.passCache);
        firstPassCalls += 1;
        if (firstPassCalls <= 2) {
          await new Promise<void>((resolve) => {
            if (firstPassCalls === 1) resolveFirstPass = resolve;
            else resolve();
          });
        }
      }
      return { kind: 'resolved' as const, identity: { displayName: 'Shared' } };
    });

    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      resolveSessionProfileIdentity,
    });
    hub.registerWorkspace({ id: 'ws', root: '/workspace-root' });
    for (const [id, h] of [
      ['s1', s1],
      ['s2', s2],
    ] as const) {
      hub.register({
        id,
        workspaceId: 'ws',
        name: id,
        cwd: '/workspace-root',
        createdAt: 'now',
        host: {
          ...h.host,
          onSelection: (listener) => {
            listener(selected('agent-1'));
            return () => undefined;
          },
        },
      });
    }
    await vi.waitFor(() => {
      expect(hub.session('s1')?.profile?.displayName).toBe('Shared');
      expect(hub.session('s2')?.profile?.displayName).toBe('Shared');
    });

    const p1 = hub.refreshSessionProfiles!();
    await vi.waitFor(() => expect(firstPassCalls).toBe(2));
    const p2 = hub.refreshSessionProfiles!();
    const p3 = hub.refreshSessionProfiles!();
    resolveFirstPass();
    await Promise.all([p1, p2, p3]);
    // Coalesced into at most 2 passes (the in-flight pass + one queued follow-up pass), sharing 1 Map per pass.
    expect(seenCaches.size).toBe(2);
    await hub.close();
  });
});
