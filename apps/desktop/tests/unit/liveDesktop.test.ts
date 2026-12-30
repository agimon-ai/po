import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { createComputerUseBinding } from '@agimon-ai/po-cli/server';
import { createComputerUseChannel } from '@agimon-ai/po-computer-use';
import type { PoComputerUseHostBinding, PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import { describe, it, expect, vi } from 'vitest';

import { attachComputerUseHostBridge } from '../../src/adapters/computerUseHostBridge';
import { createMacOsComputerUseBackend } from '../../src/adapters/macos/computerUseBackend';
import { ComputerUseBackendError } from '../../src/dataTypes/computerUseErrors';
import { ComputerUseHost } from '../../src/services/computerUseHost';
import type {
  ComputerUseBackend,
  ComputerUseDesktopOperation,
  LiveFrame,
  LiveEvent,
} from '../../src/types/computerUse';
const target = {
  scope: 'display',
  displayId: 3,
  displayName: 'Fixture',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  backingScaleFactor: 2,
  topologyFingerprint: 'pin',
};
const windowTarget = {
  bundleId: 'com.fixture',
  applicationName: 'App',
  windowTitle: 'Window',
  windowId: '22',
  processId: 2,
};
const capabilities = { vision: true, control: true, hybridInput: false };
const confirmation = {
  target: windowTarget,
  capabilities,
  activationAttemptId: 'attempt',
  activationGeneration: 1,
  requestId: 'approval',
  createdAt: 950,
  expiresAt: 2000,
  durationSeconds: 300,
  grantMode: 'live_desktop',
  retention: 'ephemeral',
  recordingAudio: 'none',
  cursorSpeed: 'normal',
  keepTrace: false,
};
const grantId = 'id1';
const executionFence = {
  grantId,
  epoch: 1,
  expiresAt: 20000,
  authorizedAt: 900,
  fingerprint: 'a'.repeat(64),
  displayId: 3,
  topologyFingerprint: 'pin',
  bundleId: 'com.fixture',
  windowId: '22',
  processId: 2,
  targetGeneration: 1,
  role: 'AXButton',
};
const click = { kind: 'pointer_click', x: 3, y: 4, button: 'left', count: 1 };
const press = { kind: 'press', snapshotId: 's', elementRef: '1' };
const action = { action: press, sequence: 1, epoch: 1, grantId, executionFence };
const emergency = { sessionId: 'session', activationAttemptId: 'attempt', revocationGeneration: 1 };
function fixture() {
  let id = 0,
    epoch = 1;
  const policy = {
    enabled: true,
    liveDesktop: {
      enabled: true,
      ...capabilities,
      cursorSpeed: 'normal' as const,
      defaultRetention: 'ephemeral' as const,
    },
  };
  let event!: (e: LiveEvent) => void, frame!: (f: LiveFrame) => void;
  const backend: ComputerUseBackend = {
    status: vi.fn(async () => ({})),
    targets: vi.fn(async () => []),
    activate: vi.fn(async () => ({ epoch: 1 })),
    act: vi.fn(async () => ({ applied: true })),
    observe: vi.fn(async () => ({})),
    stop: vi.fn(async () => ({ stopped: true })),
    emergencyStop: vi.fn(async () => true),
    control: vi.fn(async (_g, m) => ({ epoch: m === 'annotate' || m === 'set_cursor_speed' ? epoch : ++epoch })),
    subscribeLive(e, f) {
      event = e;
      frame = f;
    },
  };
  const host = new ComputerUseHost({
    hostGeneration: 'host',
    now: () => 1000,
    newId: () => 'id' + String(++id),
    policy: () => structuredClone(policy),
    backend,
  });
  const send = (operation: ComputerUseDesktopOperation, payload: unknown = confirmation, sessionId = 'session') =>
    host.handle({ version: 2, type: 'po:computer-use:request', requestId: 'r', operation, payload, sessionId });
  return { host, send, policy, backend, event, frame };
}
describe('Live Desktop boundaries', () => {
  it('only returns a Live screenshot for an explicit window request', async () => {
    const { send, backend } = fixture();
    const result = { screenshot: { mimeType: 'image/jpeg', data: 'fixture' } };
    vi.mocked(backend.observe).mockResolvedValue(result);
    expect(await send('activate')).toMatchObject({ ok: true });
    for (const payload of [{ grantId }, { grantId, includeScreenshot: false }]) {
      const response = await send('observe', payload);
      expect(response).toMatchObject({ ok: false });
      expect(response).not.toHaveProperty('result');
    }
    expect(await send('observe', { grantId, includeScreenshot: true })).toMatchObject({ ok: true, result });
  });
  it('rejects malformed, stale, unpinned and over-authorized confirmations before activation', async () => {
    const { send, backend, policy } = fixture();
    for (const change of [
      { target: { scope: 'desktop' } },
      { target: { ...target, bounds: {} } },
      { target: { ...target, displayId: 0 } },
      { target: { ...windowTarget, windowId: '' } },
      { target },
      { capabilities: { ...capabilities, hybridInput: true } },
      { capabilities: { ...capabilities, unknown: true } },
      { expiresAt: 999 },
      { activationGeneration: -1 },
      { extra: 1 },
      { recordingAudio: 'target_application' },
      { keepTrace: true },
      { cursorSpeed: undefined },
      { grantMode: undefined },
    ])
      expect(await send('activate', { ...confirmation, ...change })).toMatchObject({ ok: false });
    policy.liveDesktop.vision = false;
    expect(await send('activate')).toMatchObject({ ok: false });
    expect(backend.activate).not.toHaveBeenCalled();
  });
  it('only returns a verified Chrome identity within the same live grant and epoch', async () => {
    const { send, backend, policy } = fixture();
    const bounds = { pid: 2, left: -800, top: 0, width: 800, height: 600 };
    const query = { grantId, bounds };
    const chrome = { ...windowTarget, bundleId: 'com.google.Chrome' };
    const verify = vi.fn(async () => 22);
    backend.verifyWindow = verify;
    expect(await send('activate', { ...confirmation, target: chrome })).toMatchObject({ ok: true });
    expect(await send('verify_window', query, 'other')).toMatchObject({ ok: false });
    for (const invalid of [{ pid: 3 }, { width: 0 }, { left: 0.5 }, { windowId: 22 }])
      expect(await send('verify_window', { grantId, bounds: { ...bounds, ...invalid } })).toMatchObject({ ok: false });
    expect(verify).not.toHaveBeenCalled();
    expect(await send('verify_window', query)).toMatchObject({ ok: true, result: 22 });
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ grantId, bounds, epoch: 1, sessionId: 'session' }));
    verify.mockResolvedValueOnce(23);
    expect(await send('verify_window', query)).toMatchObject({ ok: false });
    verify.mockImplementationOnce(async () => {
      policy.liveDesktop.vision = false;
      return 22;
    });
    expect(await send('verify_window', query)).toMatchObject({ ok: false });
    expect(backend.observe).not.toHaveBeenCalled();
    expect(backend.act).not.toHaveBeenCalled();
    await send('stop', { grantId });
  });
  it('admits look-only displays but no display action', async () => {
    const { send, backend } = fixture();
    expect(
      await send('activate', { ...confirmation, target, capabilities: { ...capabilities, control: false } }),
    ).toMatchObject({ ok: true });
    expect(await send('observe', { grantId })).toMatchObject({ ok: true });
    expect(await send('act', action)).toMatchObject({ ok: false });
    expect(backend.act).not.toHaveBeenCalled();
    await send('stop', { grantId });
  });
  it.each(['stop', 'pause', 'seal', 'emergency_stop'] as const)(
    'does not queue %s behind a waiting action',
    async (operation) => {
      const { send, backend } = fixture();
      await send('activate');
      let finish!: () => void;
      vi.mocked(backend.act).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ applied: true });
          }),
      );
      const waiting = send('act', action);
      await vi.waitFor(() => expect(backend.act).toHaveBeenCalledOnce());
      try {
        expect(
          await send(operation, operation === 'emergency_stop' ? { ...emergency, grantId } : { grantId, minEpoch: 2 }),
        ).toMatchObject({ ok: true });
      } finally {
        finish();
        await waiting;
      }
      expect(backend.act).toHaveBeenCalledOnce();
    },
  );
  it('accepts a v1 Stop even after a v2 activation', async () => {
    const { send, host } = fixture();
    await send('activate');
    expect(
      await host.handle({
        version: 1,
        type: 'po:computer-use:request',
        requestId: 'legacy-stop',
        sessionId: 'session',
        operation: 'stop',
        payload: { grantId },
      }),
    ).toMatchObject({ ok: true });
  });
  it('checks both scope types and preserves pre-execution sequence through native failures', async () => {
    const { send, backend } = fixture();
    expect(await send('activate', { ...confirmation, target: windowTarget })).toMatchObject({ ok: true });
    for (const change of [
      { epoch: 0 },
      { executionFence: undefined },
      { executionFence: { ...executionFence, authorizedAt: 1001 } },
      { executionFence: { ...executionFence, expiresAt: 2400 } },
      { executionFence: { ...executionFence, fingerprint: 'malformed' } },
      { executionFence: { ...executionFence, expiresAt: 999 } },
      { executionFence: { ...executionFence, windowId: '23' } },
    ])
      expect(await send('act', { ...action, ...change })).toMatchObject({
        code: 'fence_rejected',
        details: { preExecution: true, authoritativeNextSequence: 1 },
      });
    expect(backend.act).not.toHaveBeenCalled();
    vi.mocked(backend.act).mockRejectedValueOnce(
      new ComputerUseBackendError({ code: 'fence_rejected', message: 'stale', details: { preExecution: true } }),
    );
    expect(await send('act', action)).toMatchObject({ details: { preExecution: true, authoritativeNextSequence: 1 } });
    expect(await send('act', action)).toMatchObject({ ok: true });
    expect(await send('stop', { grantId })).toMatchObject({ ok: true });
  });
  it('validates hybrid actions, disallows launch and enforces monotonic sequence', async () => {
    const { send, backend } = fixture();
    await send('activate');
    for (const item of [
      { kind: 'launch', app: 'App' },
      { kind: 'key_chord', chord: 'cmd+space' },
      { ...click, count: 3 },
      { ...click, x: 800 },
      { ...click, extra: 1 },
      { kind: 'pointer_drag', x: 0, y: 0 },
      click,
      { kind: 'pointer_drag', x: 0, y: 0, toX: 4, toY: 5 },
      { kind: 'key_chord', chord: 'cmd+a' },
    ])
      expect(await send('act', { ...action, action: item })).toMatchObject({ ok: false });
    expect(backend.act).not.toHaveBeenCalled();
    expect(await send('act', action)).toMatchObject({ ok: true });
    expect(await send('act', action)).toMatchObject({ ok: false });
    expect(await send('resync_sequence', { grantId })).toMatchObject({ result: { nextSequence: 2 } });
    await send('stop', { grantId });
  });
  it('isolates nested policy changes from availability and legacy grants', async () => {
    const { host, send, policy, backend } = fixture();
    const available = vi.fn(),
      changed = vi.fn();
    host.subscribeAvailability(available);
    host.subscribePolicy(changed);
    await send('activate');
    policy.liveDesktop.enabled = false;
    await host.refreshAvailability();
    expect(backend.emergencyStop).toHaveBeenCalledWith(grantId);
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({ revokedGrants: [{ sessionId: 'session', grantId, reason: 'live_policy_disabled' }] }),
    );
    expect(
      await send('activate', {
        requestId: 'legacy',
        target: windowTarget,
        durationSeconds: 60,
        createdAt: 900,
        confirmationExpiresAt: 2000,
        confirmedAt: 940,
        traceConsent: false,
        caller: { locality: 'approval', approvalId: 'a' },
      }),
    ).toMatchObject({ ok: true });
    policy.liveDesktop.enabled = true;
    await host.refreshAvailability();
    expect(available).not.toHaveBeenCalled();
    expect(backend.stop).not.toHaveBeenCalled();
    policy.enabled = false;
    await host.refreshAvailability();
    expect(available).toHaveBeenCalled();
    expect(backend.stop).toHaveBeenCalled();
  });
  it('revokes live consent on provider changes without invalidating legacy availability', async () => {
    const { host, backend, send } = fixture();
    const changes = vi.fn(),
      availability = vi.fn();
    host.subscribePolicy(changes);
    host.subscribeAvailability(availability);
    await send('activate');
    await host.refreshAvailability(true);
    expect(backend.emergencyStop).toHaveBeenCalledWith(grantId);
    expect(changes).toHaveBeenCalledWith(
      expect.objectContaining({ revokedGrants: [{ sessionId: 'session', grantId, reason: 'live_provider_changed' }] }),
    );
    expect(availability).not.toHaveBeenCalled();
    expect(
      await send('activate', { ...confirmation, requestId: 'pending', activationAttemptId: 'other' }),
    ).toMatchObject({ ok: false });
  });
  it('revokes only a matching capability and fences a disabled hybrid grant', async () => {
    const { send, host, backend, policy } = fixture();
    await send('activate', { ...confirmation, capabilities: { ...capabilities, hybridInput: false } });
    policy.liveDesktop.hybridInput = true;
    await host.refreshAvailability();
    expect(await send('act', { ...action, action: click })).toMatchObject({ ok: false });
    expect(backend.emergencyStop).not.toHaveBeenCalled();
    policy.liveDesktop.control = false;
    await host.refreshAvailability();
    expect(backend.emergencyStop).toHaveBeenCalledOnce();
  });
  it('cancels queued attempts, distinguishes foreign stops and quarantines unverified exits', async () => {
    const { host, backend, send } = fixture();
    expect(await host.emergencyStop(emergency)).toEqual({ status: 'no_grant_created' });
    expect(await send('activate')).toMatchObject({ ok: false });
    await send('activate', { ...confirmation, activationAttemptId: 'new', requestId: 'new' });
    expect(await host.emergencyStop(emergency)).toEqual({ status: 'no_grant_created' });
    expect(backend.emergencyStop).not.toHaveBeenCalled();
    vi.mocked(backend.emergencyStop!).mockResolvedValue(false);
    expect(await send('emergency_stop', { grantId, revocationGeneration: 2 })).toMatchObject({
      result: { status: 'quarantined' },
    });
    expect(await send('activate')).toMatchObject({ ok: false });
  });
  it('rechecks late exit only for a matching Stop and shares concurrent retries', async () => {
    const { host, backend, send } = fixture();
    const stop = vi.mocked(backend.emergencyStop!);
    stop.mockResolvedValueOnce(false);
    await send('activate');
    const request = { ...emergency, grantId };
    expect(await host.emergencyStop(request)).toEqual({ status: 'quarantined' });
    expect(await host.emergencyStop({ ...request, activationAttemptId: 'stale' })).toEqual({
      status: 'no_grant_created',
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(
      await send('activate', { ...confirmation, requestId: 'blocked', activationAttemptId: 'blocked' }),
    ).toMatchObject({ ok: false });
    const confirmed = { status: 'confirmed_revoked' };
    expect(await Promise.all([host.emergencyStop(request), host.emergencyStop(request)])).toEqual([
      confirmed,
      confirmed,
    ]);
    expect(stop).toHaveBeenLastCalledWith(grantId);
    expect(await send('activate', { ...confirmation, requestId: 'next', activationAttemptId: 'next' })).toMatchObject({
      ok: true,
    });
    expect(await host.emergencyStop(request)).toEqual(confirmed);
    expect(stop).toHaveBeenCalledTimes(2);
    await host.stopActive();
  });
  it('revokes immediately on filter uncertainty without waiting for the broker', async () => {
    const { send, event, backend } = fixture();
    await send('activate');
    event({ event: 'filter_uncertain', grantId, epoch: 2 });
    expect(await send('observe', { grantId })).toMatchObject({ ok: false });
    expect(backend.observe).not.toHaveBeenCalled();
    expect(backend.emergencyStop).toHaveBeenCalledWith(grantId);
  });
  it('runs priority operations during stalled act and gates resume on seal epoch', async () => {
    const { send, backend } = fixture();
    await send('activate');
    let resolve!: (value: unknown) => void;
    vi.mocked(backend.act).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const act = send('act', action);
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalled());
    expect(await send('lease_status', { grantId }, 'foreign')).toMatchObject({ result: { ownedBySession: false } });
    expect(await send('pause', { grantId })).toMatchObject({ result: { epoch: 2 } });
    expect(await send('seal', { grantId, minEpoch: 3 })).toMatchObject({ result: { epoch: 3 } });
    const resume = {
      grantId,
      expectedRequestId: confirmation.requestId,
      expectedEpoch: 3,
      verifyUnsealed: true,
      expectedPhase: 'sealed',
    };
    for (const expectedRequestId of [undefined, 'other'])
      expect(await send('resume', { ...resume, expectedRequestId })).toMatchObject({ ok: false });
    expect(backend.control).toHaveBeenCalledTimes(2);
    expect(await send('resume', { ...resume, expectedEpoch: 2 })).toMatchObject({ ok: false });
    expect(await send('resume', resume)).toMatchObject({ result: { epoch: 4 } });
    resolve({});
    await act;
    expect(await send('set_cursor_speed', { grantId, cursorSpeed: 'slow' })).toMatchObject({ ok: true });
    expect(await send('annotate', { grantId, epoch: 4, annotation: { rect: target.bounds } })).toMatchObject({
      ok: true,
    });
    await send('stop', { grantId });
  });
  it('carries a Desktop fence rejection through CLI IPC to /hub/complete', async () => {
    const { host, backend } = fixture();
    const peer = Object.assign(new EventEmitter(), {
      connected: true,
      versions: { electron: '44.7.0' },
      send(message: unknown, callback?: (error: Error | null) => void) {
        queueMicrotask(() => {
          child.emit('message', structuredClone(message));
          callback?.(null);
        });
        return true;
      },
    });
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      send: (message: unknown) => peer.emit('message', structuredClone(message)),
    });
    const bridge = attachComputerUseHostBridge(child as never, host, undefined, 'a'.repeat(64));
    const scope = { sessionId: 'session', cwd: '/repo' };
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const completions: unknown[] = [];
    let binding: PoComputerUseHostBinding | undefined;
    let source: ReturnType<PoHubChannel['start']> | undefined;
    try {
      binding = await createComputerUseBinding(peer as never);
      if (!binding?.policy) throw new Error('Expected Desktop v2');
      binding.claimApproved!(scope.sessionId, confirmation.requestId);
      await binding.request(scope, {
        operation: 'activate',
        payload: { ...confirmation, caller: { locality: 'approval', approvalId: confirmation.requestId } },
      });
      for (const annotation of [{ rect: target.bounds, pendingApproval: true }, { clear: true }]) {
        const payload = { grantId, epoch: 1, annotation };
        expect(await binding.request(scope, { operation: 'annotate', payload })).toEqual({ epoch: 1 });
        expect(backend.control).toHaveBeenLastCalledWith(grantId, 'annotate', payload);
      }
      source = createComputerUseChannel().start({
        sessions: () => [scope],
        computerUse: binding,
        directEvents: { subscribe: () => () => {}, publish: vi.fn(), close: vi.fn() },
        publish: vi.fn(),
        onNotice: vi.fn(),
        async requestSessionApi(_, request) {
          switch (request.path) {
            case '/hub/state':
              return Response.json({ sessionId: scope.sessionId, phase: 'active', revision: 1, wake: 1 });
            case '/hub/authorization':
              return Response.json({ grantId });
            case '/hub/next':
              return Response.json({
                id: 'pending',
                operation: 'act',
                grantId,
                sequence: 1,
                payload: press,
                executionFence: { ...executionFence, expiresAt: 999 },
              });
            case '/hub/complete':
              completions.push({ method: request.method, body: JSON.parse(String(request.body)) });
              return Response.json({ ok: true });
            default:
              throw new Error('Unexpected route: ' + request.path);
          }
        },
      });
      source.sessionAdded?.(scope);
      await vi.waitFor(() =>
        expect(completions).toEqual([
          {
            method: 'POST',
            body: {
              id: 'pending',
              code: 'fence_rejected',
              error: 'Invalid execution fence.',
              details: { preExecution: true, authoritativeNextSequence: 1 },
            },
          },
        ]),
      );
      expect(backend.act).not.toHaveBeenCalled();
    } finally {
      source?.close();
      binding?.close?.();
      now.mockRestore();
      await bridge.close();
    }
  });
  it('negotiates v2, separates tier slots and rejects unsolicited frames even while recording', async () => {
    const { host, frame, event, policy, backend } = fixture();
    const pipe = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      send: vi.fn(),
      stdio: [null, null, null, null, pipe],
    });
    const bridge = attachComputerUseHostBridge(child as never, host, undefined, 'token');
    const emit = (payload: unknown) => child.emit('message', payload);
    emit({ type: 'po:computer-use:hello', version: 1, versions: [2, 1], requestId: 'hello' });
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ version: 2, liveDesktopProtocol: 11, policy, frameFd: 4 }),
    );
    const request = {
      type: 'po:computer-use:request',
      version: 2,
      operation: 'activate',
      requestId: 'a',
      sessionId: 'session',
      payload: { ...confirmation, retention: 'record' },
    };
    emit(request);
    await vi.waitFor(() =>
      expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'a', ok: true })),
    );
    emit({ ...request, requestId: 'act', operation: 'act', payload: { ...action, epoch: 0 } });
    await vi.waitFor(() =>
      expect(child.send).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'act', details: { preExecution: true, authoritativeNextSequence: 1 } }),
      ),
    );
    const bytes = Buffer.from('image');
    const meta = { epoch: 1, sealed: false, grantId };
    frame({ meta, bytes });
    expect(bytes).toEqual(Buffer.alloc(5));
    expect(pipe.read()).toBeNull();
    event({ event: 'takeover', grantId, epoch: 2 });
    frame({ meta, bytes });
    expect(pipe.read()).toBeNull();
    expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ event: 'takeover', sessionId: 'session' }));
    for (let i = 0; i < 16; i++)
      emit({
        ...request,
        type: 'po:computer-use:control',
        operation: 'lease_status',
        payload: { grantId },
        requestId: String(i),
      });
    for (let i = 0; i < 128; i++) emit({ ...request, operation: 'status', requestId: 's' + String(i) });
    emit({
      ...request,
      type: 'po:computer-use:emergency-stop',
      operation: 'emergency_stop',
      payload: emergency,
      requestId: 'stop',
    });
    await vi.waitFor(() => expect(backend.emergencyStop).toHaveBeenCalled());
    policy.liveDesktop.vision = false;
    await host.refreshAvailability();
    expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'po:computer-use:policy', policy }));
    await bridge.close();
  });
});
vi.mock('electron', () => ({ systemPreferences: {} }));

// A fixture process, not the native helper. It ignores TERM so the test can
// distinguish a signal request from a confirmed process exit.
const program = String.raw`
const fs=require('node:fs');
const write=(key,value)=>fs.writeFileSync(__dirname+'/'+key,String(value));
process.on('SIGTERM',()=>write('term','yes'));
const behavior=fs.readFileSync(__dirname+'/mode','utf8');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 write(method,process.pid);
 if(method==='hello'&&params.requestId!=='approval')process.exit(2);
 if(method===behavior)return;
 if(method==='verify_window')return console.log(JSON.stringify({id,ok:true,result:params.epoch===1&&params.bounds.pid===2?22:null}));
 if(method==='act' && behavior==='typing')return console.log(JSON.stringify({id,ok:true,result:params.action}));
 if(method==='act' && ['app_reply_timeout','action_refused','mismatch'].includes(behavior)) return console.log(JSON.stringify({id,ok:false,error:{code:behavior==='mismatch'?'app_reply_timeout':behavior,details:{sequence:behavior==='mismatch'?2:1}}}));
 if(method==='act')return console.log(JSON.stringify({id,ok:false,error:{code:'fence_rejected',details:{preExecution:true}}}));
 if(method==='observe'){
 const meta=Buffer.from(JSON.stringify({epoch:1,grantId:params.grantId,sealed:false}));
 const header=Buffer.alloc(12);header.writeUInt32BE(1);header.writeUInt32BE(meta.length,4);header.writeUInt32BE(3,8);
 fs.writeSync(3,header);fs.writeSync(3,meta);fs.writeSync(3,Buffer.from('abc'));
 }
 const result=method==='shutdown'?{stopped:true}:{epoch:1,liveDesktopProtocol:behavior==='old'?undefined:11};
 if(method==='shutdown'&&behavior!=='ephemeral')result.artifact={kind:'screen_recording',path:require('node:path').join(require('node:os').tmpdir(),'po-computer-use',params.grantId,'recording.mp4'),contentType:'video/mp4',audioScope:behavior};
 console.log(JSON.stringify({id,ok:true,result}));
 if(method==='shutdown')process.exit(0);
});`;
async function daemon(mode: string) {
  const directory = await mkdtemp(join(tmpdir(), 'po-live-fixture-'));
  const helperPath = join(directory, 'helper');
  await writeFile(helperPath, '#!' + process.execPath + '\n' + program, { mode: 0o700 });
  await writeFile(join(directory, 'mode'), mode);
  const grant = randomUUID();
  const backend = createMacOsComputerUseBackend({ helperPath });
  const host = new ComputerUseHost({
    hostGeneration: 'host',
    newId: () => grant,
    now: () => 1000,
    backend,
    policy: () => ({
      enabled: true,
      liveDesktop: { enabled: true, ...capabilities, cursorSpeed: 'normal', defaultRetention: 'ephemeral' },
    }),
  });
  return {
    grant,
    host,
    read: (key: string) => readFile(join(directory, key), 'utf8'),
    send: (operation: ComputerUseDesktopOperation, payload: unknown) =>
      host.handle({
        type: 'po:computer-use:request',
        version: 2,
        operation,
        sessionId: 'session',
        requestId: operation,
        payload,
      }),
    async dispose() {
      await host.revoke('test');
      await rm(directory, { force: true, recursive: true });
      await rm(join(tmpdir(), 'po-computer-use', grant), { force: true, recursive: true });
    },
  };
}
describe('inherited helper channels', () => {
  it.each(['hello', 'shutdown'])('preempts hung %s and verifies process exit', async (mode) => {
    const { grant, host, read, send, dispose } = await daemon(mode);
    try {
      const activation = send('activate', confirmation);
      if (mode === 'shutdown') expect(await activation).toMatchObject({ ok: true });
      const stalled = mode === 'hello' ? activation : send('stop', { grantId: grant });
      let pid = 0;
      await vi.waitFor(async () => {
        pid = Number(await read(mode));
        expect(pid).toBeGreaterThan(0);
      });
      expect(await host.emergencyStop(emergency)).toEqual({ status: 'confirmed_revoked' });
      expect(await read('term')).toBe('yes');
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await stalled).toMatchObject({ ok: false });
    } finally {
      await dispose();
    }
  });
  it('routes scoped window verification through v2 IPC and the grant daemon without observation', async () => {
    const { grant, host, send, dispose } = await daemon('ephemeral');
    const child = Object.assign(new EventEmitter(), { connected: true, send: vi.fn(), stdio: [] });
    const bridge = attachComputerUseHostBridge(child as never, host, undefined, 'token');
    try {
      child.emit('message', { type: 'po:computer-use:hello', version: 1, versions: [2, 1], requestId: 'hello' });
      const chrome = { ...windowTarget, bundleId: 'com.google.Chrome' };
      expect(await send('activate', { ...confirmation, target: chrome })).toMatchObject({ ok: true });
      child.emit('message', {
        type: 'po:computer-use:request',
        version: 2,
        sessionId: 'session',
        requestId: 'verify',
        operation: 'verify_window',
        payload: { grantId: grant, bounds: { pid: 2, left: -800, top: 0, width: 800, height: 600 } },
      });
      await vi.waitFor(() =>
        expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'verify', ok: true, result: 22 })),
      );
      await send('stop', { grantId: grant });
    } finally {
      await bridge.close();
      await dispose();
    }
  });
  it('rejects a legacy helper but keeps legacy Stop available', async () => {
    const { send, grant, dispose } = await daemon('old');
    try {
      expect(await send('activate', confirmation)).toMatchObject({ ok: false });
      expect(await send('emergency_stop', { ...emergency, grantId: grant })).toMatchObject({ ok: true });
    } finally {
      await dispose();
    }
  });
  it.each(['app_reply_timeout', 'action_refused', 'mismatch'])('consumes exactly one sequence for %s', async (mode) => {
    const { send, grant, dispose } = await daemon(mode);
    try {
      expect(await send('activate', confirmation)).toMatchObject({ ok: true });
      const input = { ...action, grantId: grant, executionFence: { ...executionFence, grantId: grant } };
      expect(await send('act', input)).toMatchObject(
        mode === 'mismatch'
          ? { code: 'outcome_uncertain' }
          : { code: mode, details: { sequence: 1, authoritativeNextSequence: 2 } },
      );
      expect(await send('act', input)).toMatchObject({ code: 'invalid_request' });
    } finally {
      await dispose();
    }
  });
  it('uses the exact Live type value and never relays ephemeral stream frames', async () => {
    const { send, host, grant, dispose } = await daemon('typing');
    const listener = vi.fn();
    host.subscribeLive(listener);
    try {
      expect(await send('activate', confirmation)).toMatchObject({ ok: true });
      await send('observe', { grantId: grant });
      const text = '  🌍\nText  ';
      const typed = { ...press, kind: 'type' };
      const result = await send('act', {
        ...action,
        action: { ...typed, text },
        grantId: grant,
        executionFence: { ...executionFence, grantId: grant },
      });
      expect(result.ok && result.result).toEqual({ ...typed, value: text });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      await dispose();
    }
  });
  it('carries real NDJSON fence errors and drops unsolicited binary frames while recording', async () => {
    const { send, host, grant, dispose } = await daemon('none');
    try {
      const listener = vi.fn();
      host.subscribeLive(listener);
      expect(await send('activate', { ...confirmation, retention: 'record' })).toMatchObject({ ok: true });
      expect(await send('observe', { grantId: grant })).toMatchObject({ ok: true });
      expect(
        await send('act', { ...action, grantId: grant, executionFence: { ...executionFence, grantId: grant } }),
      ).toMatchObject({ code: 'fence_rejected', details: { preExecution: true, authoritativeNextSequence: 1 } });
      expect(await send('stop', { grantId: grant })).toMatchObject({ result: { stopped: true } });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      await dispose();
    }
  });
  it.each([
    ['record', 'none', true],
    ['record', 'target_application', false],
    ['ephemeral', 'none', false],
  ] as const)('enforces %s stop receipt with audio scope %s', async (retention, mode, ok) => {
    const { send, grant, dispose } = await daemon(mode);
    try {
      expect(await send('activate', { ...confirmation, retention })).toMatchObject({ ok: true });
      expect(await send('stop', { grantId: grant })).toMatchObject({ ok });
    } finally {
      await dispose();
    }
  });
});
