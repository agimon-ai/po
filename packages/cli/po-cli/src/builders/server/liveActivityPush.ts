import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import {
  createNativePushSender,
  decideSessionFinished,
  SESSION_FINISHED_COOLDOWN_MS,
} from '@agimon-ai/po-notification';
import type { RemoteRuntime } from '@agimon-ai/po-remote';

type Remote = RemoteRuntime['remote'];
type Owner = ReturnType<Remote['listLiveActivityRegistrations']>[number];
type Session = ReturnType<HeadlessHub['snapshot']>[number];
type Sender = Pick<ReturnType<typeof createNativePushSender>, 'sendLiveActivity'>;
// Four refreshes/hour/activity, not a streaming or per-tool transport. A missed refresh has ample grace.
const REFRESH_MS = 15 * 60 * 1000;
const STALE_SECONDS = 60 * 60;
const RETENTION_SECONDS = 15 * 60;

/** Host-owned display state, independent of ordinary notification delivery and sender lifetime. */
export function subscribeLiveActivityPush(
  hub: Pick<HeadlessHub, 'onEvent' | 'snapshot' | 'sessionService'>,
  remote: Pick<Remote, 'state' | 'listLiveActivityRegistrations'> & {
    clearLiveActivityRegistration: (
      ...args: Parameters<Remote['clearLiveActivityRegistration']>
    ) => boolean | Promise<boolean>;
  },
  sender: Sender,
  notice: (message: string) => void,
  reaches: (notificationId: string, sessionId: string) => boolean,
) {
  type Held = {
    owner: Owner;
    busy: boolean;
    dirty: boolean;
    version: number;
    sessionFingerprint?: string;
    timestamp: number;
    displayed?: string;
    sentAt?: number;
    holdingSince?: number;
    timer?: ReturnType<typeof setTimeout>;
    timerAt?: number;
  };
  const held = new Map<string, Held>();
  const idleAfter = new Map<string, number>();
  const phases = new Map(hub.snapshot().map((session) => [session.id, session.phase]));
  let closed = false;
  const keyOf = (owner: Owner) => JSON.stringify([owner.notificationId, owner.registration.activityId]);
  const sessionOf = (owner: Owner) => hub.snapshot().find((session) => session.id === owner.registration.sessionId);
  const fingerprint = (session: Session | undefined) =>
    JSON.stringify(
      session && [
        session.id,
        session.name,
        session.phase,
        session.awaitingInput,
        session.pendingApprovalCount,
        session.backgroundWorkActive,
        session.pendingMessageCount,
        session.lastSettledAt,
      ],
    );
  const clear = (owner: Owner) =>
    remote.clearLiveActivityRegistration(owner.notificationId, owner.registration.activityId, owner.registration.token);
  const later = (item: Held, delay: number) => {
    const at = Date.now() + Math.max(1, delay);
    if (item.timerAt !== undefined && item.timerAt <= at) return;
    if (item.timer !== undefined) clearTimeout(item.timer);
    item.timerAt = at;
    item.timer = setTimeout(
      () => {
        item.timer = undefined;
        item.timerAt = undefined;
        reconcile();
      },
      Math.max(1, delay),
    );
    item.timer.unref?.();
  };
  const deliver = async (item: Held) => {
    const owner = item.owner;
    const { registration } = owner;
    const version = item.version;
    const session = sessionOf(owner);
    const before = fingerprint(session);
    const visible = reaches(owner.notificationId, registration.sessionId);
    const expired = registration.expiresAt <= Date.now();
    const obsolete = () => {
      // Every continuation re-reads all three authorities, including reach, even when the token changed.
      const current = remote
        .listLiveActivityRegistrations({ includeExpired: true })
        .find((entry) => keyOf(entry) === keyOf(owner));
      const latest = sessionOf(owner);
      const reachable = reaches(owner.notificationId, registration.sessionId);
      return (
        closed ||
        remote.state().status !== 'on' ||
        item.version !== version ||
        JSON.stringify(current) !== JSON.stringify(owner) ||
        fingerprint(latest) !== before ||
        reachable !== visible ||
        expired !== registration.expiresAt <= Date.now()
      );
    };
    let status = 'unavailable';
    let end = !session || !visible || registration.expiresAt <= Date.now();
    let finished = false;
    if (!end && session) {
      if (session.awaitingInput) status = 'question';
      else if ((session.pendingApprovalCount ?? 0) > 0) status = 'approval';
      else if (
        session.phase !== 'idle' ||
        session.backgroundWorkActive === true ||
        (session.pendingMessageCount ?? 0) > 0
      )
        status = 'working';
      else if (session.backgroundWorkActive === false) {
        const wait = (idleAfter.get(session.id) ?? 0) - Date.now();
        if (wait > 0) later(item, wait);
        else {
          const state = await hub.sessionService.readExecutionState?.(session.id).catch(() => {
            notice('Live Activity completion check unavailable.');
            return undefined;
          });
          if (obsolete()) {
            item.dirty = true;
            return;
          }
          const decision = decideSessionFinished(state, item.holdingSince, Date.now());
          if (decision.action === 'hold') item.holdingSince = decision.holdingSince;
          if (decision.action === 'hold' || decision.action === 'recheck') {
            status = 'working';
            later(item, decision.delayMs);
          } else if (decision.action === 'stand-down') status = 'working';
          else if (decision.action === 'finished') {
            status = 'finished';
            finished = true;
            end = true;
          }
        }
      }
    }
    if (obsolete()) {
      item.dirty = true;
      return;
    }
    const { nameFallback, ...presentation } = registration.presentation;
    const props = {
      ...presentation,
      name: session?.name.trim() || nameFallback || '',
      status,
      approvalCount: session?.pendingApprovalCount ?? 0,
      approvalLabel: presentation.approvalLabel.replaceAll('{count}', String(session?.pendingApprovalCount ?? 0)),
    };
    const displayed = JSON.stringify([end, props]);
    if (displayed === item.displayed && Date.now() - (item.sentAt ?? 0) < REFRESH_MS) return;
    const timestamp = Math.max(Math.floor(Date.now() / 1000), item.timestamp + 1);
    item.timestamp = timestamp;
    const result = await sender.sendLiveActivity(
      { activityToken: registration.token, environment: registration.environment },
      {
        timestamp,
        contentState: { name: 'SessionActivity', props },
        ...(end
          ? { event: 'end' as const, dismissalDate: Math.floor(Date.now() / 1000) + (finished ? RETENTION_SECONDS : 0) }
          : { event: 'update' as const, staleDate: Math.floor(Date.now() / 1000) + STALE_SECONDS }),
      },
    );
    const outdated = obsolete();
    // Compare-and-clear is mandatory even for invalid responses to an older rotated token.
    if (!closed && (result.invalid || (end && !outdated))) await clear(owner);
    if (outdated) {
      // A stale send may still have reached the device. Repair it even if the latest state matches our prior send.
      item.displayed = undefined;
      item.dirty = true;
      return;
    }
    if (end) {
      if (item.timer !== undefined) clearTimeout(item.timer);
      item.timer = undefined;
      item.timerAt = undefined;
    }
    item.displayed = displayed;
    item.sentAt = Date.now();
  };
  const pump = (item: Held) => {
    if (item.busy || closed || remote.state().status !== 'on') return;
    item.busy = true;
    item.dirty = false;
    void deliver(item)
      .catch(() => notice('Live Activity delivery or completion check failed.'))
      .finally(() => {
        item.busy = false;
        if (item.dirty) reconcile();
      });
  };
  function reconcile() {
    if (closed || remote.state().status !== 'on') return;
    const owners = remote.listLiveActivityRegistrations({ includeExpired: true });
    for (const owner of owners) {
      const key = keyOf(owner);
      let item = held.get(key);
      if (!item) {
        item = { owner, busy: false, dirty: false, version: 0, timestamp: 0 };
        held.set(key, item);
      } else if (JSON.stringify(item.owner) !== JSON.stringify(owner)) {
        item.owner = owner;
        item.version++;
        item.displayed = undefined;
        item.holdingSince = undefined;
      }
      const currentSession = sessionOf(owner);
      const currentFingerprint = fingerprint(currentSession);
      if (item.sessionFingerprint !== currentFingerprint) {
        item.sessionFingerprint = currentFingerprint;
        item.version++;
        if (currentSession?.phase !== 'idle') item.holdingSince = undefined;
      }
      if (owner.registration.expiresAt > Date.now()) later(item, owner.registration.expiresAt - Date.now());
      item.dirty = true;
      pump(item);
    }
  }
  const unsubscribe = hub.onEvent((event) => {
    if (event.kind === 'frame') return;
    if (event.kind === 'upsert') {
      if (event.session.phase === 'idle' && phases.get(event.session.id) !== 'idle')
        idleAfter.set(event.session.id, Date.now() + SESSION_FINISHED_COOLDOWN_MS);
      phases.set(event.session.id, event.session.phase);
    } else if (event.kind === 'removed') {
      phases.delete(event.sessionId);
      idleAfter.delete(event.sessionId);
    }
    reconcile();
  });
  const refresh = setInterval(reconcile, REFRESH_MS);
  refresh.unref?.();
  reconcile();
  return {
    enrolled: reconcile,
    stop() {
      closed = true;
      unsubscribe();
      clearInterval(refresh);
      for (const item of held.values()) if (item.timer !== undefined) clearTimeout(item.timer);
      held.clear();
    },
  };
}
