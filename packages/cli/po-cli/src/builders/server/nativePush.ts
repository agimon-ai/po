import type { NotificationsAlertsConfig } from '@agimon-ai/po-config';
import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { ConnectionAccess } from '@agimon-ai/po-core/headlessProtocol';
import { formatMessage, type PoLangService } from '@agimon-ai/po-core/locale';
import {
  classifyNotificationAlert,
  createPoNotificationEntryData,
  invalidatedIdleNoticeId,
  isPoNotificationEntryData,
  notificationDialogEventKey,
  notificationEntryEventKey,
  notificationFinishedEventKey,
  PO_IDLE_FEEDBACK_REF_KIND,
  PO_NOTIFICATION_ENTRY_TYPE,
  type PoNotificationAlertCategory,
} from '@agimon-ai/po-core/notification';
import { BACKGROUND_CONTEXT, readBoundedFile, type FileSystem } from '@agimon-ai/po-core/platform';
import {
  createNativePushSender,
  decideNotificationDelivery,
  decideSessionFinished,
  externalAlertNotification,
  SESSION_FINISHED_COOLDOWN_MS,
  type NotificationTranslate,
  settledNotification,
} from '@agimon-ai/po-notification';
import type { RemoteRuntime } from '@agimon-ai/po-remote';
import { Result } from 'effect';
import { Base64 } from 'effect/encoding';

type Sender = Pick<ReturnType<typeof createNativePushSender>, 'send' | 'close'>;
type Credentials = Parameters<typeof createNativePushSender>[0];
type Remote = RemoteRuntime['remote'];
type Registration = Parameters<Sender['send']>[0];
type SendMeta = Parameters<Sender['send']>[3];
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const FANOUT = 4;
const MAX_PENDING = 64;
const SEND_TIMEOUT_MS = 10_000;
const DEFAULT_ACK_DEFER_MS = 1_500;

type NotifyAttention = NonNullable<ConnectionAccess['notifyAttention']>;

/** Host-only dispatch gate. Without a preference reader no collaboration push is sent. */
export interface AttentionPushGate {
  readonly hostId: string;
  readonly preferences: (actorId: string) => Promise<{ mention?: boolean; reply?: boolean }>;
}

/** What the owner's own phones are told about a position. The name is the assistant's, or its position's title. */
export interface OwnerAlertPush {
  readonly alertId: string;
  readonly name: string;
  readonly kind: 'missed' | 'falling' | 'blocked';
  /** Re-checked before a queued or suspended alert is delivered; false or a thrown error drops it. */
  readonly stillValid?: () => boolean;
}

export interface SubscribeNativePushOptions {
  /** Alerts about the owner's business. They reach phones of the host owner only, never a teammate's. */
  readonly ownerAlerts?: { bind(listener: ((alert: OwnerAlertPush) => void) | undefined): void };
  readonly attention?: AttentionPushGate & { bind(listener: NotifyAttention | undefined): void };
  /** Reads effective host+workspace `notifications.alerts` dynamically at dispatch time. */
  readonly readAlerts?: (
    sessionId: string,
    cwd?: string,
  ) => Promise<NotificationsAlertsConfig | undefined> | NotificationsAlertsConfig | undefined;
  /** Maps a push registration's `notificationId` to the canonical authenticated recipient id. */
  readonly recipientOf?: (notificationId: string) => string | undefined;
  /** Bounded deferral window (ms) awaiting recipient-bound `ackNotificationDelivery` when a live client is connected. */
  readonly deferMs?: number;
}

/** Startup-only host credential loading. Diagnostics deliberately exclude paths and caught errors. */
export async function loadNativePushCredentials(
  environment: Record<string, string | undefined>,
  fs: FileSystem,
  notice: (message: string) => void,
): Promise<Credentials> {
  const credentials: Credentials = { timeoutMs: SEND_TIMEOUT_MS };
  const read = async (file: string) =>
    new TextDecoder().decode(await readBoundedFile(fs, file, MAX_CREDENTIAL_BYTES, BACKGROUND_CONTEXT));
  const decodePkcs8Pem = (pem: string): ArrayBuffer => {
    const match = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PRIVATE KEY-----\s*$/u.exec(
      pem.trim(),
    );
    if (!match?.[1]) throw new Error('Invalid key');
    const bytes = Result.getOrThrow(Base64.decode(match[1].replace(/\s+/gu, '')));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  };
  try {
    const { PO_APNS_KEY_FILE: file, PO_APNS_KEY_ID: keyId, PO_APNS_TEAM_ID: teamId } = environment;
    if (!file || !keyId || !teamId || !/^[A-Z0-9]{10}$/u.test(keyId) || !/^[A-Z0-9]{10}$/u.test(teamId))
      throw new Error('Unavailable credentials');
    const key = await read(file);
    await globalThis.crypto.subtle.importKey(
      'pkcs8',
      decodePkcs8Pem(key),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    credentials.apns = { key, keyId, teamId };
  } catch {
    notice('Native push APNs disabled: missing or invalid credentials.');
  }
  try {
    const file = environment.PO_FCM_SERVICE_ACCOUNT_FILE;
    if (!file) throw new Error('Unavailable credentials');
    const value: unknown = JSON.parse(await read(file));
    if (!value || typeof value !== 'object') throw new Error('Invalid account');
    const account = value as Record<string, unknown>;
    const { client_email: clientEmail, private_key: privateKey, project_id: projectId } = account;
    if (
      account.type !== 'service_account' ||
      typeof clientEmail !== 'string' ||
      !/^[^\s@]+@[^\s@]+$/u.test(clientEmail) ||
      typeof projectId !== 'string' ||
      !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/u.test(projectId) ||
      typeof privateKey !== 'string'
    )
      throw new Error('Invalid account');
    const parsed = await globalThis.crypto.subtle.importKey(
      'pkcs8',
      decodePkcs8Pem(privateKey),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    if (((parsed.algorithm as { readonly modulusLength?: number }).modulusLength ?? 0) < 2048)
      throw new Error('Invalid key');
    credentials.fcm = { clientEmail, privateKey, projectId };
  } catch {
    notice('Native push FCM disabled: missing or invalid credentials.');
  }
  return credentials;
}

function endpoint(registration: Registration): string {
  return JSON.stringify([
    registration.platform,
    registration.token,
    registration.hostRef ?? null,
    registration.platform === 'ios' ? registration.environment : null,
  ]);
}

/** One live subscription for the entire hub, with no transcript reads or socket dependency. */
export function subscribeNativePush(
  hub: Pick<
    HeadlessHub,
    | 'onEvent'
    | 'snapshot'
    | 'sessionService'
    | 'hasNotificationDelivery'
    | 'onNotificationDelivery'
    | 'hasLiveRecipient'
  >,
  remote: Pick<Remote, 'state' | 'listNativePushRegistrations' | 'clearNativePushRegistration'>,
  sender: Sender,
  notice: (message: string) => void,
  /** Whether the person a registered device belongs to may see the session. Absent tells every device. */
  canReach?: (notificationId: string, sessionId: string) => boolean,
  /** The host's language packs. Absent, or without a pack for a device's locale, pushes stay English. */
  lang?: () => Promise<Pick<PoLangService, 't'> | undefined>,
  options?: SubscribeNativePushOptions,
): () => void {
  const reaches = canReach ?? (() => true);
  type Notification = Parameters<Sender['send']>[1];
  type Job = {
    owners: ReturnType<Remote['listNativePushRegistrations']>;
    /** Rendered at delivery in the receiving device's language. */
    render: (t: NotificationTranslate) => Notification | undefined;
    sessionId: string;
    meta?: SendMeta;
    stillValid?: () => boolean;
    recipientId?: string;
    /** Belongs to no session, so only a phone of the host owner may get it. */
    ownerOnly?: true;
  };
  const isOwnerPhone = (notificationId: string): boolean => options?.recipientOf?.(notificationId) === 'host:owner';
  const mayGet = (job: Job, notificationId: string): boolean =>
    job.ownerOnly ? isOwnerPhone(notificationId) : reaches(notificationId, job.sessionId);
  const pending: Job[] = [];
  const deferredTimers = new Set<ReturnType<typeof setTimeout>>();
  const deferMs = options?.deferMs ?? DEFAULT_ACK_DEFER_MS;
  let active = 0;
  let closed = false;
  const isStillValid = (stillValid?: () => boolean): boolean => {
    if (!stillValid) return true;
    try {
      return stillValid() === true;
    } catch {
      return false;
    }
  };
  const isAcked = (notificationId: string, sessionId: string, eventKey: string | undefined): boolean => {
    if (!eventKey || !options?.recipientOf) return false;
    const recipientId = options.recipientOf(notificationId);
    if (!recipientId) return false;
    return hub.hasNotificationDelivery?.(recipientId, sessionId, eventKey) === true;
  };
  const runWorker = async (): Promise<void> => {
    active++;
    try {
      while (!closed && pending.length > 0) {
        const job = pending.shift()!;
        if (!isStillValid(job.stillValid) || remote.state().status !== 'on') continue;
        const current = remote.listNativePushRegistrations();
        const owners = job.owners.filter(
          (owner) =>
            // Asked again at delivery: a share taken back or recipient ack while the job waited tells nobody.
            mayGet(job, owner.notificationId) &&
            !isAcked(owner.notificationId, job.sessionId, job.meta?.eventKey) &&
            current.some(
              (held) =>
                held.notificationId === owner.notificationId &&
                endpoint(held.registration) === endpoint(owner.registration),
            ),
        );
        if (owners.length === 0) continue;
        // Enrollment may have changed language while this job waited; use the current registration.
        const registration = current.find(
          (held) =>
            held.notificationId === owners[0]!.notificationId &&
            endpoint(held.registration) === endpoint(owners[0]!.registration),
        )!.registration;
        const deliver = async (service: Pick<PoLangService, 't'> | undefined) => {
          const notification = job.render((key, fallback, vars) =>
            service ? service.t(registration.locale, key, fallback, vars) : formatMessage(fallback, vars),
          );
          // Language loading may suspend past revocation or a device changing accounts.
          if (
            job.recipientId &&
            (remote.state().status !== 'on' ||
              !remote
                .listNativePushRegistrations()
                .some(
                  (owner) =>
                    endpoint(owner.registration) === endpoint(registration) &&
                    owners.some((original) => original.notificationId === owner.notificationId) &&
                    options?.recipientOf?.(owner.notificationId) === job.recipientId &&
                    mayGet(job, owner.notificationId) &&
                    !isAcked(owner.notificationId, job.sessionId, job.meta?.eventKey),
                ))
          )
            return undefined;
          return closed || notification === undefined || !isStillValid(job.stillValid)
            ? undefined
            : sender.send(registration, notification, job.sessionId, job.meta);
        };
        // Without language packs the send starts at once, as it always has.
        try {
          const result = await (lang === undefined ? deliver(undefined) : lang().then(deliver));
          if (!closed && result?.invalid)
            for (const owner of owners)
              await remote.clearNativePushRegistration(owner.notificationId, owner.registration);
        } catch {
          notice('Native push delivery failed.');
        }
      }
    } finally {
      active--;
    }
  };
  const enqueueGroup = (job: Job): void => {
    if (closed || !isStillValid(job.stillValid) || remote.state().status !== 'on' || job.owners.length === 0) return;
    if (pending.length + active >= MAX_PENDING) return; // Best effort, never an outbox.
    pending.push(job);
    if (active < FANOUT) void runWorker();
  };
  options?.ownerAlerts?.bind(({ alertId, name, kind, stillValid }) => {
    const valid: Job['stillValid'] = () => !closed && remote.state().status === 'on' && isStillValid(stillValid);
    if (!valid()) return;
    const groups = new Map<string, Job['owners']>();
    for (const owner of remote.listNativePushRegistrations()) {
      if (!isOwnerPhone(owner.notificationId)) continue;
      const device = endpoint(owner.registration);
      groups.set(device, [...(groups.get(device) ?? []), owner]);
    }
    for (const owners of groups.values())
      enqueueGroup({
        owners,
        sessionId: '',
        ownerOnly: true,
        recipientId: 'host:owner',
        meta: { refKind: 'objectives', refId: 'alerts', eventKey: 'objectives:' + alertId },
        stillValid: valid,
        render: (t) =>
          createPoNotificationEntryData({
            title:
              kind === 'blocked'
                ? t('intelligence.objectives.alert.blocked', '{name} is blocked', { name })
                : kind === 'falling'
                  ? t('intelligence.objectives.alert.falling', '{name} is falling behind', { name })
                  : t('intelligence.objectives.alert.missed', '{name} missed a target', { name }),
            body: t('intelligence.objectives.name', 'Objectives'),
            attention: true,
          }),
      });
  });
  const attention = options?.attention;
  // Best-effort per-host replay window. Reserve before asynchronous preference reads.
  const seenAttention = new Set<string>();
  attention?.bind(async ({ sessionId, eventId, recipientId, kind }) => {
    if (closed || !canReach || !attention.hostId || !options?.recipientOf || remote.state().status !== 'on') return;
    try {
      let recipient = recipientId;
      if (recipientId !== 'host:owner') {
        const pair: unknown = JSON.parse(recipientId);
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !pair.every((value) => typeof value === 'string' && value && !value.includes('\0')) ||
          JSON.stringify(pair) !== recipientId
        )
          return;
        recipient = 'member:' + pair.join('\0');
      }
      const key = JSON.stringify([recipientId, attention.hostId, sessionId, eventId]);
      if (seenAttention.has(key)) return;
      seenAttention.add(key);
      if (seenAttention.size > 1024) seenAttention.delete(seenAttention.values().next().value!);
      if ((await attention.preferences(recipientId))[kind] === false || closed) return;
      const groups = new Map<string, Job['owners']>();
      for (const owner of remote.listNativePushRegistrations()) {
        if (options.recipientOf(owner.notificationId) !== recipient || !reaches(owner.notificationId, sessionId))
          continue;
        const device = endpoint(owner.registration);
        const group = groups.get(device) ?? [];
        group.push(owner);
        groups.set(device, group);
      }
      for (const owners of groups.values())
        enqueueGroup({
          owners,
          sessionId,
          recipientId: recipient,
          meta: { refKind: 'message', refId: eventId, eventKey: 'attention:' + eventId },
          render: () => createPoNotificationEntryData({ title: 'Po', body: 'Open Po to view a new message.' }),
        });
    } catch {
      notice('Native attention push unavailable.');
    }
  });
  const enqueue = (
    category: PoNotificationAlertCategory,
    render: Job['render'],
    sessionId: string,
    meta?: SendMeta,
    stillValid?: Job['stillValid'],
  ): void => {
    if (closed || remote.state().status !== 'on' || category === 'none') return;
    const cwd = tracked.get(sessionId)?.session.cwd;
    const dispatch = (alerts: NotificationsAlertsConfig | undefined) => {
      if (closed || !isStillValid(stillValid) || remote.state().status !== 'on') return;
      if (
        decideNotificationDelivery({
          category,
          alerts,
          targetVisible: false,
          appActive: false,
          preferInApp: false,
        }) === 'suppress'
      ) {
        return;
      }
      const immediateGroups = new Map<string, Job['owners']>();
      const deferredGroups = new Map<string, Job['owners']>();
      for (const owner of remote.listNativePushRegistrations()) {
        if (!reaches(owner.notificationId, sessionId)) continue;
        if (isAcked(owner.notificationId, sessionId, meta?.eventKey)) continue;
        const recipientId = options?.recipientOf?.(owner.notificationId);
        const shouldDefer =
          deferMs > 0 &&
          meta?.eventKey !== undefined &&
          recipientId !== undefined &&
          hub.hasLiveRecipient?.(recipientId, sessionId) === true;
        const target = shouldDefer ? deferredGroups : immediateGroups;
        const key = endpoint(owner.registration);
        const group = target.get(key);
        if (group) group.push(owner);
        else target.set(key, [owner]);
      }
      for (const owners of immediateGroups.values()) enqueueGroup({ owners, render, sessionId, meta, stillValid });
      for (const owners of deferredGroups.values()) {
        const timer = setTimeout(() => {
          deferredTimers.delete(timer);
          if (closed || !isStillValid(stillValid)) return;
          const remaining = owners.filter(
            (owner) =>
              reaches(owner.notificationId, sessionId) && !isAcked(owner.notificationId, sessionId, meta?.eventKey),
          );
          enqueueGroup({ owners: remaining, render, sessionId, meta, stillValid });
        }, deferMs);
        timer.unref?.();
        deferredTimers.add(timer);
      }
    };
    if (!options?.readAlerts) {
      dispatch(undefined);
      return;
    }
    try {
      const result = options.readAlerts(sessionId, cwd);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).then(dispatch, () => dispatch(undefined));
      } else {
        dispatch(result as NotificationsAlertsConfig | undefined);
      }
    } catch {
      dispatch(undefined);
    }
  };
  type Session = ReturnType<HeadlessHub['snapshot']>[number];
  type Tracked = {
    session: Session;
    running: boolean;
    run: number;
    dialogs: Set<string>;
    activeIdleRefId?: string;
    warned: boolean;
    timer?: ReturnType<typeof setTimeout>;
    holdingSince?: number;
  };
  const tracked = new Map<string, Tracked>();
  const cancel = (held: Tracked): void => {
    if (held.timer !== undefined) clearTimeout(held.timer);
    held.timer = undefined;
    held.holdingSince = undefined;
  };
  const later = (sessionId: string, held: Tracked, run: number, delayMs: number): void => {
    if (held.timer !== undefined) clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      held.timer = undefined;
      void finished(sessionId, held, run);
    }, delayMs);
    held.timer.unref?.();
  };
  /** Same completion test autostop applies before it closes a session: cooldown, holding work, then idle. */
  const finished = async (sessionId: string, held: Tracked, run: number): Promise<void> => {
    if (held.session.parentSessionId !== undefined || remote.state().status !== 'on') return;
    // A session waiting on the person (a dialog, or the idle check's verdict) already sent its attention push.
    const current = () =>
      !closed &&
      tracked.get(sessionId) === held &&
      held.run === run &&
      held.session.phase === 'idle' &&
      !held.session.awaitingInput;
    if (!current()) return;
    try {
      // Hub summaries do not maintain pendingMessageCount. Only the host knows its queue.
      const state = await hub.sessionService.readExecutionState?.(sessionId);
      if (!current() || remote.state().status !== 'on') return;
      const decision = decideSessionFinished(state, held.holdingSince, Date.now());
      if (decision.action === 'unavailable') throw new Error('Execution state unavailable');
      if (decision.action === 'hold') {
        held.holdingSince = decision.holdingSince;
        later(sessionId, held, run, decision.delayMs);
        return;
      }
      if (decision.action === 'recheck') later(sessionId, held, run, decision.delayMs);
      else if (decision.action === 'finished')
        enqueue(
          classifyNotificationAlert({ source: 'finished' }),
          (t) =>
            createPoNotificationEntryData(
              settledNotification({ cwd: held.session.cwd, sessionName: held.session.name }, t),
            ),
          sessionId,
          { eventKey: notificationFinishedEventKey(sessionId, run) },
          current,
        );
    } catch {
      // ponytail: mirrors without a state reader stay quiet; add a mirror reader for completion parity.
      if (current() && remote.state().status === 'on' && !held.warned) {
        held.warned = true;
        notice('Native push completion check unavailable.');
      }
    }
  };
  const track = (session: Session): void => {
    let held = tracked.get(session.id);
    if (!held) {
      held = { session, running: false, run: 0, dialogs: new Set(), warned: false };
      tracked.set(session.id, held);
    }
    held.session = session;
    if (session.phase === 'turn' && !held.running) {
      held.activeIdleRefId = undefined;
      cancel(held);
      held.running = true;
      held.run++;
      held.dialogs.clear();
    } else if (session.phase === 'idle' && held.running) {
      held.running = false;
      later(session.id, held, held.run, SESSION_FINISHED_COOLDOWN_MS);
    }
  };
  for (const session of hub.snapshot()) track(session);
  const unsubscribe = hub.onEvent((event) => {
    if (closed) return;
    if (event.kind === 'upsert') {
      track(event.session);
      return;
    }
    if (event.kind === 'removed') {
      const held = tracked.get(event.sessionId);
      if (held) cancel(held);
      tracked.delete(event.sessionId);
      return;
    }
    if (event.kind !== 'frame') return;
    const invalidated = invalidatedIdleNoticeId(event.frame);
    if (invalidated !== undefined) {
      const held = tracked.get(event.sessionId);
      if (held?.activeIdleRefId === invalidated) held.activeIdleRefId = undefined;
      return;
    }
    // Ordinary toasts stay in-app; only attention notices go to devices.
    if (event.frame.type === 'entry_appended') {
      const entry = event.frame.entry as { id?: unknown; customType?: unknown; data?: unknown } | undefined;
      const data = entry?.data;
      if (entry?.customType === PO_NOTIFICATION_ENTRY_TYPE && isPoNotificationEntryData(data)) {
        const category = classifyNotificationAlert({ source: 'entry', entry: data });
        if (category === 'none') return;
        const entryId =
          typeof entry.id === 'string' && entry.id.trim()
            ? entry.id.trim()
            : `${data.ref?.kind ?? 'notice'}:${data.ref?.id ?? data.timestamp ?? Date.now()}`;
        const eventKey = notificationEntryEventKey(event.sessionId, entryId);
        // External lock-screen copy uses strictly allowlisted generic localized strings; never private titles.
        const approvalSource =
          category === 'approvals' &&
          event.localization?.body?.key === 'approval.notice.body' &&
          typeof event.localization.body.vars?.source === 'string'
            ? event.localization.body.vars.source
            : undefined;
        const subtitle = tracked.get(event.sessionId)?.session.name.trim() || '';
        const refKind =
          data.ref?.kind === 'approval' || data.ref?.kind === 'feedback' || data.ref?.kind === 'idle-feedback'
            ? data.ref.kind
            : undefined;
        let stillValid: Job['stillValid'];
        if (data.ref?.kind === PO_IDLE_FEEDBACK_REF_KIND) {
          const held = tracked.get(event.sessionId);
          if (!held || held.session.phase !== 'idle' || !held.session.awaitingInput) return;
          const { run } = held;
          const refId = data.ref.id;
          held.activeIdleRefId = refId;
          stillValid = () =>
            !closed &&
            tracked.get(event.sessionId) === held &&
            held.run === run &&
            held.session.phase === 'idle' &&
            held.session.awaitingInput === true &&
            held.activeIdleRefId === refId;
        }
        enqueue(
          category,
          (t) => {
            const generic = externalAlertNotification(
              category === 'approvals' ? 'approvals' : 'input',
              t,
              approvalSource,
            );
            return createPoNotificationEntryData({
              title: generic.title,
              subtitle,
              body: generic.body,
              level: data.level,
              attention: true,
              ...(data.ref ? { ref: data.ref } : {}),
            });
          },
          event.sessionId,
          {
            ...(refKind && data.ref?.id ? { refKind, refId: data.ref.id } : {}),
            eventKey,
          },
          stillValid,
        );
      }
      return;
    }
    if (event.frame.type !== 'extension_ui_request') return;
    const { frame, sessionId } = event;
    const held = tracked.get(sessionId);
    if (
      !held ||
      held.session.parentSessionId !== undefined ||
      held.session.phase !== 'turn' ||
      typeof frame.method !== 'string' ||
      !['select', 'confirm', 'input', 'editor'].includes(frame.method) ||
      typeof frame.id !== 'string' ||
      !frame.id.trim() ||
      held.dialogs.has(frame.id)
    )
      return;
    held.dialogs.add(frame.id);
    const { run } = held;
    const eventKey = notificationDialogEventKey(sessionId, frame.id);
    enqueue(
      classifyNotificationAlert({ source: 'dialog', eligible: true }),
      (t) => {
        const generic = externalAlertNotification('input', t);
        return createPoNotificationEntryData({
          title: generic.title,
          subtitle: held.session.name.trim(),
          body: generic.body,
          attention: true,
        });
      },
      sessionId,
      { eventKey },
      () =>
        !closed &&
        tracked.get(sessionId) === held &&
        held.run === run &&
        held.session.phase === 'turn' &&
        held.session.awaitingInput !== false,
    );
  });
  return () => {
    closed = true;
    pending.length = 0;
    for (const timer of deferredTimers) clearTimeout(timer);
    deferredTimers.clear();
    for (const held of tracked.values()) cancel(held);
    tracked.clear();
    attention?.bind(undefined);
    options?.ownerAlerts?.bind(undefined);
    unsubscribe();
    sender.close();
  };
}
