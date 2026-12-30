import { EventEmitter } from 'node:events';

import type {
  PoComputerUseHostBinding,
  PoComputerUseSessionAccess,
  PoHubChannel,
  PoHubChannelHost,
} from '@agimon-ai/po-core/hubChannel';
import { onTestFinished } from 'vitest';

export const sessionId = 'work';
export const capabilities = { vision: true, control: true, hybridInput: false };
const scope = { sessionId, cwd: '/work' };
const window = { windowId: '42', processId: 42, bundleId: 'com.fixture' };
const target = { ...window, applicationName: 'Settings', windowTitle: 'Private window' };
export const fingerprint = 'b'.repeat(64);
const button = {
  ref: 'item',
  role: 'AXButton',
  label: 'Notifications',
  enabled: true,
  focused: true,
  secure: false,
  actions: ['press'],
  bounds: { x: 1, y: 2, width: 10, height: 12 },
  fingerprint,
  identity: { ...window, role: 'AXButton', displayId: 1, topologyFingerprint: 'topology', targetGeneration: 1 },
};
// Like most real scroll areas, this one has no name and does not move. Only its contents do.
const area = {
  ref: 'area',
  role: 'AXScrollArea',
  enabled: true,
  focused: false,
  secure: false,
  actions: ['scroll'],
  bounds: { x: 0, y: 0, width: 400, height: 600 },
  fingerprint: 'c'.repeat(64),
  identity: { ...button.identity, role: 'AXScrollArea' },
};
export async function mac(changes: boolean) {
  const {
    createComputerUseBinding,
  }: { createComputerUseBinding(peer: EventEmitter): Promise<PoComputerUseHostBinding> } = await import(
    new URL('../../../cli/po-cli/dist/server.mjs', import.meta.url).href
  );
  const { createComputerUseChannel }: { createComputerUseChannel(): PoHubChannel } = await import(
    new URL('../../po-computer-use/dist/index.mjs', import.meta.url).href
  );
  const operations: string[] = [];
  const actions: unknown[] = [];
  const peer = new EventEmitter();
  const ran = (kind: string) =>
    actions.filter((sent) => (sent as { action: { kind: string } }).action.kind === kind).length;
  function respond(operation: string, payload: unknown) {
    operations.push(operation);
    switch (operation) {
      case 'targets':
        return [target];
      case 'activate':
        return { grantId: 'grant', target, epoch: 1, expiresAt: Date.now() + 60000 };
      case 'observe':
        return {
          snapshotId: crypto.randomUUID(),
          observedAt: Date.now(),
          truncated: false,
          elements: [
            area,
            {
              ...button,
              state: changes ? ran('press') : 0,
              bounds: { ...button.bounds, y: button.bounds.y + 100 - 30 * ran('scroll') },
            },
          ],
        };
      case 'annotate':
        return { epoch: 1 };
      case 'act':
        actions.push(payload);
        return { applied: true };
      case 'emergency_stop':
        return { status: 'confirmed_revoked' };
      default:
        throw new Error('Unexpected Mac request ' + operation);
    }
  }
  const binding = await createComputerUseBinding(
    Object.assign(peer, {
      connected: true,
      versions: { electron: '44' },
      send(message: { type: string; operation: string; payload: unknown }) {
        if (message.type.endsWith(':close')) return true;
        const result = message.type.endsWith(':hello')
          ? {
              ...message,
              type: message.type.replace(/:hello$/u, ':ready'),
              version: 2,
              token: 'a'.repeat(64),
              enabled: true,
              liveDesktopProtocol: 11,
              policy: {
                enabled: true,
                liveDesktop: { enabled: true, ...capabilities, defaultRetention: 'ephemeral', cursorSpeed: 'normal' },
              },
            }
          : {
              ...message,
              type: message.type.replace(/:[^:]+$/u, ':response'),
              hostGeneration: 'desktop',
              ok: true,
              result: respond(message.operation, message.payload),
            };
        queueMicrotask(() => peer.emit('message', structuredClone(result)));
        return true;
      },
    }),
  );
  if (!binding?.available) throw new Error('Desktop handshake failed');
  onTestFinished(() => binding.close?.());
  const desktop: PoComputerUseSessionAccess = {
    available: binding.available,
    policy: binding.policy,
    authorize: (headers) => binding.authorize!(headers),
    claim: (headers) => binding.claimSession!(sessionId, headers),
    claimApproved: (id) => binding.claimApproved!(sessionId, id),
    releaseApproved: (id) => binding.releaseApproved!(sessionId, id),
    subscribe: (listener) => binding.subscribe!(listener, sessionId),
    subscribeControlEvents: binding.subscribeControlEvents!.bind(binding, sessionId),
    // The fake Mac supplies no continuous video pipe. All reads still cross IPC.
    subscribeFrames: (_grant, _epoch, listener) => {
      events.on('frame', listener);
      return () => {
        events.off('frame', listener);
      };
    },
    targets: async (signal) => (await binding.request(scope, { operation: 'targets', signal })) as [typeof target],
  };
  const events = new EventEmitter();
  const directEvents = {
    publish(type: string, id: string, data: unknown) {
      events.emit(type + id, data);
    },
    subscribe(type: string, id: string, listener: (data: unknown) => void) {
      events.on(type + id, listener);
      return () => {
        events.off(type + id, listener);
      };
    },
    close() {
      events.removeAllListeners();
    },
  };
  const notices: string[] = [];
  function connect(fetch: (request: Request) => Promise<Response>) {
    const call = (path: string, body?: string) =>
      fetch(
        new Request('https://local' + path, {
          headers: { authorization: 'Bearer hub' },
          ...(body ? { method: 'POST', body } : {}),
        }),
      );
    const source = createComputerUseChannel().start({
      computerUse: binding,
      directEvents,
      sessions: () => [scope],
      publish: (...args: unknown[]) => events.emit('published', ...args),
      onNotice: (message: string) => notices.push(message),
      requestSessionApi: (_: unknown, request: { path: string; body?: string }) => call(request.path, request.body),
    } as unknown as PoHubChannelHost);
    onTestFinished(() => source.close());
    source.sessionAdded?.(scope);
    return call;
  }
  return { desktop, directEvents, connect, operations, actions, notices };
}
