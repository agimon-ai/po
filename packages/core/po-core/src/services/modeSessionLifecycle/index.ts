import type { AsyncContextCarrier, PoAsyncContextService } from '@agimon-ai/po-contract';

import type { PoServerScopeService, PoServiceBindingMetadata } from '../../schemas/serverScope';
import type { ModeSessionLifecycleCoordinator } from '../../schemas/serverTransaction';
import { checkParticipantProvider } from '../../server/serverScopeProvenance';

interface Session {
  readonly action: AsyncContextCarrier<{ signal: AbortSignal; token: object }>;
  started: boolean;
  stopped: boolean;
  lastPublishedKey: string | null;
  activeOwnerToken: Generation | null;
  suppressProjectionWrites: boolean;
}
interface Generation {
  token: object;
  session: Session;
  publish?: () => Promise<void>;
}
const sessions = new WeakMap<object, Session>();
const grants = new WeakMap<PoServerScopeService, Generation>();

export function bindSessionModeLifecycle(
  scope: PoServerScopeService,
  host: object,
  metadata: PoServiceBindingMetadata,
  asyncContext?: PoAsyncContextService,
): void {
  if (scope.level !== 'session' || !checkParticipantProvider('po/mode-catalog', metadata)) return;
  let session = sessions.get(host);
  if (!session) {
    if (!asyncContext) throw new Error('This operation requires the host AsyncContext service.');
    session = {
      action: asyncContext.create<{ signal: AbortSignal; token: object }>(),
      started: false,
      stopped: false,
      lastPublishedKey: null,
      activeOwnerToken: null,
      suppressProjectionWrites: true,
    };
  }
  sessions.set(host, session);
  grants.set(scope, { session, token: Object.freeze({}) });
}

/** Only the host can promote a generation. Never invoke package callbacks during promotion. */
export function commitSessionModeLifecycle(scope: PoServerScopeService): void {
  const generation = grants.get(scope);
  if (!generation) return;
  generation.session.activeOwnerToken = generation;
  generation.session.suppressProjectionWrites = true;
}
export function finishSessionModeLifecycle(host: object): void {
  const session = sessions.get(host);
  if (session) session.suppressProjectionWrites = false;
}
export async function publishSessionModeLifecycle(host: object): Promise<void> {
  await sessions.get(host)?.activeOwnerToken?.publish?.();
}
export function disposeSessionModeLifecycle(host: object): void {
  const session = sessions.get(host);
  if (!session) return;
  session.stopped = true;
  session.activeOwnerToken = null;
  sessions.delete(host);
}

interface ModeLifecycleLease extends ModeSessionLifecycleCoordinator {
  active(): boolean;
  runAction<T>(signal: AbortSignal, invoke: () => T): T;
  actionAborted(): boolean;
  start(): void;
  stop(): void;
  published(key: string): void;
  onPublish(publish: () => Promise<void>): void;
  release(): void;
}

/** A projected scope is the capability. Package names and copied scope fields are insufficient. */
export function getSessionModeLifecycle(scope: PoServerScopeService): ModeLifecycleLease {
  const generation = grants.get(scope);
  if (!generation) throw new Error('Mode session lifecycle requires an authenticated mode scope.');
  const { session } = generation;
  const active = () => session.activeOwnerToken === generation && !session.stopped;
  return {
    active,
    runAction(signal, invoke) {
      return session.action.run({ signal, token: generation.token }, invoke);
    },
    actionAborted() {
      const execution = session.action.current();
      return execution !== undefined && (execution.signal.aborted || execution.token !== generation.token || !active());
    },
    get started() {
      return session.started;
    },
    get stopped() {
      return session.stopped;
    },
    get lastPublishedKey() {
      return session.lastPublishedKey;
    },
    get activeOwnerToken() {
      return session.activeOwnerToken?.token ?? null;
    },
    get suppressProjectionWrites() {
      return !active() || session.suppressProjectionWrites;
    },
    start() {
      if (active()) session.started = true;
    },
    stop() {
      if (active()) session.stopped = true;
    },
    published(key) {
      if (active()) session.lastPublishedKey = key;
    },
    onPublish(publish) {
      generation.publish = publish;
    },
    release() {
      grants.delete(scope);
      delete generation.publish;
      if (session.activeOwnerToken === generation) session.activeOwnerToken = null;
    },
  };
}
