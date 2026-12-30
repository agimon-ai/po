// Calendar on the cloud: one authority object (the self-hosted owner, or the org's network object) keeps the
// schedule and fires into session objects; each session serves Calendar through a remote root over RPC.
import type { PoFederationClient } from '@agimon-ai/po-core';
import type { PoHubSessionExecutionState } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { Effect } from 'effect';
import { Check } from 'typebox/value';
import {
  CalendarAssignmentSchema,
  canonicalCalendarJson,
  createCalendarCloudAuthority,
  createCalendarRemoteRoot,
} from 'virtual:po-worker-bindings';

import type {
  CalendarAssignment,
  CalendarCloudAuthority,
  CalendarCloudReply,
  CalendarCloudRequest,
  CalendarCloudSessions,
  CalendarJobLane,
  CalendarJobReservation,
  CalendarProfileGrant,
  CalendarRoot,
  CalendarSetupResult,
  CalendarVerifiedWorkerContext,
  CalendarWorkerDecision,
  CalendarWorkerReceiveReply,
  CalendarWorkerRequest,
} from '../../workerBindings';
import { DurableObjectDatabase } from './durableObjectDatabase';

type CalendarEvent = Parameters<CalendarCloudSessions['run']>[1];
type CalendarOccurrence = Parameters<CalendarCloudSessions['run']>[2];
type CalendarOccurrencePatch = Awaited<ReturnType<CalendarCloudSessions['run']>>;

/** Every cloud session starts here. */
const SESSION_DIRECTORY = '/workspace';
const EXECUTOR_POLL_MS = 100;
const EXECUTOR_WAIT_MS = 15_000;

/** The session object a Calendar call comes from or goes to. Hosted sessions carry their org. */
export interface CalendarCaller {
  org?: string;
  workspaceId: string;
  sessionId: string;
}

/** Binding-only Calendar methods of the authority object. */
export interface CalendarWorkerLane {
  context: CalendarVerifiedWorkerContext;
  lane: CalendarJobLane;
}

export interface CalendarAuthorityRpc {
  calendarWorkerLanes(caller: CalendarCaller, setupDigest: string): Promise<CalendarWorkerLane[]>;
  calendarWorkerCall(
    caller: CalendarCaller,
    context: CalendarVerifiedWorkerContext,
    request: CalendarWorkerRequest,
  ): Promise<CalendarWorkerDecision | CalendarWorkerReceiveReply>;
  calendarCall(
    caller: CalendarCaller,
    request: CalendarCloudRequest,
    admittedMember?: PoSessionStarter,
  ): Promise<CalendarCloudReply>;
  calendarReadProfileGrant?(
    caller: CalendarCaller,
    reservation: CalendarJobReservation,
    snapshotDigest: string,
  ): Promise<CalendarProfileGrant | undefined>;
  calendarPresence(caller: CalendarCaller, live: boolean): Promise<void>;
}

export type CalendarWakeResult = Awaited<ReturnType<NonNullable<CalendarCloudSessions['wakeWorker']>>>;
/** Binding-only Calendar methods of a session object. */
export interface CalendarSessionRpc {
  calendarConfigure(caller: CalendarCaller, selection: CalendarAssignment): Promise<void>;
  calendarWake(caller: CalendarCaller, workerOnly?: true, lane?: CalendarJobLane): Promise<CalendarWakeResult | void>;
  calendarState(caller: CalendarCaller): Promise<PoHubSessionExecutionState>;
  /** Resolves once the turn settles. */
  calendarPrompt(caller: CalendarCaller, text: string): Promise<void>;
  calendarRelease(caller: CalendarCaller): Promise<boolean>;
  calendarRun(
    caller: CalendarCaller,
    event: CalendarEvent,
    occurrence: CalendarOccurrence,
  ): Promise<CalendarOccurrencePatch>;
  calendarCancel(caller: CalendarCaller, eventId: string): Promise<void>;
}

export interface SessionCalendar {
  root: CalendarRoot;
  run(event: CalendarEvent, occurrence: CalendarOccurrence): Promise<CalendarOccurrencePatch>;
  setSetup(read: () => Promise<CalendarSetupResult>): void;
  cancel(eventId: string): void;
  /** Queue snapshots are execution-local and never read back mutable authority events. */
  execute(
    sessionId: string,
    event: CalendarEvent,
    occurrence: CalendarOccurrence,
    signal: AbortSignal,
  ): Promise<CalendarOccurrencePatch>;
  /** Tells the authority this session booted or was released. Never throws. */
  presence(live: boolean): Promise<void>;
}

/** The session side: Calendar's tools and API reach the authority, and its fires run on this session's executor. */
export function createSessionCalendar(
  authority: CalendarAuthorityRpc,
  caller: CalendarCaller,
  onError: (error: unknown) => void,
  central: boolean,
  pinnedProfile?: string,
  /** A private profile session schedules nothing until owner-only Calendar runs exist. */
  privateProfile = false,
): SessionCalendar {
  let readSetup: (() => Promise<CalendarSetupResult>) | undefined;
  const root = createCalendarRemoteRoot(async (request, admittedMember) => {
    if (!central) return authority.calendarCall(caller, request);
    if (['create', 'writeSourced', 'update'].includes(request.method)) {
      if (privateProfile)
        return { ok: false, status: 409, error: 'Calendar is unavailable for a private profile session.' };
      if (pinnedProfile && (!admittedMember || request.method === 'writeSourced'))
        return {
          ok: false,
          status: 403,
          error: `Calendar cannot schedule pinned profile '${pinnedProfile}' without a verified enabling member.`,
        };
      if (!readSetup) throw new Error('Calendar setup is not ready.');
      const setup = await readSetup();
      const index = request.method === 'create' ? 0 : 1;
      const value = request.args[index];
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Calendar write.');
      const draft = value as {
        assignment?: CalendarAssignment;
        centralJob?: { portable?: boolean };
        target?: CalendarEvent['target'];
        prompt?: unknown;
      };
      if (pinnedProfile) {
        if (request.owner.level !== 'session' || (request.method === 'create' && typeof draft.prompt !== 'string'))
          return { ok: false, status: 403, error: 'Named Calendar requires a session-owned prompt.' };
        if (request.method === 'update' && !Number.isSafeInteger(request.args[2]))
          return { ok: false, status: 409, error: 'Read the current Calendar revision before editing this event.' };
      }
      if (draft.centralJob?.portable && !setup.portable) throw new Error('This Calendar setup is not portable.');
      const assignment = draft.assignment;
      if (
        assignment !== undefined &&
        !(request.method === 'update' && assignment === null) &&
        !Check(CalendarAssignmentSchema, assignment)
      )
        throw new Error('Invalid Calendar assignment.');
      if (
        assignment &&
        Object.entries(assignment).some(
          ([axis, wanted]) =>
            wanted !== undefined &&
            canonicalCalendarJson(wanted) !== canonicalCalendarJson(setup.assignment[axis as keyof CalendarAssignment]),
        )
      )
        throw new Error('The requested Calendar assignment is not applied in this session.');
      const args = request.args.slice();
      args[index] = {
        ...value,
        ...((request.method === 'update' ? assignment : draft.target?.kind === 'newSession')
          ? { assignment: setup.assignment }
          : {}),
      };
      const checked = { ...request, args, setupDigest: setup.digest };
      return admittedMember
        ? authority.calendarCall(caller, checked, admittedMember)
        : authority.calendarCall(caller, checked);
    }
    // Reads and stopping work need identity, not a ready execution profile.
    return authority.calendarCall(caller, { ...request, setupDigest: 'identity-only' });
  }, onError);
  const running = new Map<string, AbortController>();
  const occurrences = new Map<string, CalendarOccurrence>();
  const getOccurrence = root.store.getOccurrence.bind(root.store);
  root.store.getOccurrence = async (id) => occurrences.get(id) ?? getOccurrence(id);
  return {
    root,
    setSetup(read) {
      readSetup = read;
    },
    async execute(sessionId, event, occurrence, signal) {
      if (occurrences.has(occurrence.id) || [...occurrences.values()].some((entry) => entry.eventId === event.id))
        throw new Error('This Calendar event is already executing.');
      occurrences.set(occurrence.id, { ...occurrence, sessionId, state: 'running' });
      try {
        const executor = root.executors.get(sessionId);
        if (!executor) throw new Error('The target session does not include the calendar layer.');
        return await executor.run({ event, occurrence: { ...occurrence, sessionId, state: 'running' }, signal });
      } finally {
        occurrences.delete(occurrence.id);
      }
    },
    async run(event, occurrence) {
      const controller = new AbortController();
      running.set(event.id, controller);
      try {
        // Calendar's session mount registers the executor while the session boots.
        for (let waited = 0; ; waited += EXECUTOR_POLL_MS) {
          const executor = root.executors.get(caller.sessionId);
          if (executor) return await executor.run({ event, occurrence, signal: controller.signal });
          if (waited >= EXECUTOR_WAIT_MS) throw new Error('The target session does not include the calendar layer.');
          await Effect.runPromise(Effect.sleep(EXECUTOR_POLL_MS));
        }
      } finally {
        if (running.get(event.id) === controller) running.delete(event.id);
      }
    },
    presence: (live) => authority.calendarPresence(caller, live).catch(onError),
    cancel(eventId) {
      running.get(eventId)?.abort(new Error('Calendar event cancelled.'));
    },
  };
}

/** The workspaces and sessions Calendar may fire into. */
export interface CalendarDirectory {
  workspaces: readonly { id: string; name: string }[];
  sessions: readonly { sessionId: string; workspaceId: string; name: string }[];
}

/** What the authority object knows about its workspaces and sessions, from its own storage or its host's directory. */
export interface CalendarAuthorityHost {
  storage: DurableObjectStorage;
  /** Sets or clears the Calendar's next wake-up. An object with other alarms folds it into its own. */
  arm(at: number | undefined): Promise<void>;
  armWorker?(at: number | undefined): Promise<void>;
  armRetention?(at: number | undefined): Promise<void>;
  hostId: string;
  /** Defaults to the real clock. */
  now?: () => number;
  client: PoFederationClient;
  member?: (caller: import('@agimon-ai/po-core/packageApi').PoFederationCaller) => Promise<boolean>;
  directory(): Promise<CalendarDirectory>;
  resolveSession(id: string): Promise<CalendarDirectory['sessions'][number] | undefined>;
  resolveWorkspace(id: string): Promise<CalendarDirectory['workspaces'][number] | undefined>;
  /** `startedByOf`: a session whose recorded creator the new session takes, when the host keeps creators. */
  createSession(
    workspaceId: string,
    name: string,
    startedByOf?: string,
    selection?: CalendarAssignment,
  ): Promise<{ sessionId: string } | undefined>;
  caller(workspaceId: string, sessionId: string): CalendarCaller;
  session(caller: CalendarCaller): CalendarSessionRpc;
  /** Reports a failure that no caller is waiting on, such as a scheduled fire, in the owning object's log. */
  onError(error: unknown): void;
}

export interface OpenCalendarAuthority extends CalendarCloudAuthority {
  /** A session's own call: it may use its session, its workspace, and the store reads its executor needs. */
  call(caller: CalendarCaller, request: CalendarCloudRequest): Promise<CalendarCloudReply>;
  presence(caller: CalendarCaller, live: boolean): Promise<void>;
  /** Rereads the directory, before the Calendar API answers from it. */
  refresh(): Promise<void>;
}

export async function openCalendarAuthority(host: CalendarAuthorityHost): Promise<OpenCalendarAuthority> {
  const sql = host.storage.sql;
  // ponytail: an object evicted without a release still reads live, so a fire treats it as open and does not
  // release it afterwards. Idle objects evict on their own, so the cost is a missed release, not a stuck session.
  sql.exec('CREATE TABLE IF NOT EXISTS calendar_presence (session TEXT PRIMARY KEY)');
  const mark = (sessionId: string, live: boolean) => {
    if (live) sql.exec('INSERT OR IGNORE INTO calendar_presence (session) VALUES (?)', sessionId);
    else sql.exec('DELETE FROM calendar_presence WHERE session=?', sessionId);
  };
  let listed: CalendarDirectory = { workspaces: [], sessions: [] };
  const refresh = async () => {
    listed = await host.directory();
  };
  const listedSession = async (caller: CalendarCaller) =>
    (await host.resolveSession(caller.sessionId))?.workspaceId === caller.workspaceId;
  const routes = new Map<string, string>();
  const resolveSession = async (sessionId: string) => {
    const row = await host.resolveSession(sessionId);
    if (row) routes.set(sessionId, row.workspaceId);
    else routes.delete(sessionId);
    return row;
  };
  const target = (sessionId: string) => {
    const workspaceId = routes.get(sessionId);
    if (!workspaceId) throw new Error('The target session is no longer available.');
    const caller = host.caller(workspaceId, sessionId);
    return { caller, rpc: host.session(caller) };
  };
  const sessions = {
    resolveSession,
    resolveWorkspace: (id: string) => host.resolveWorkspace(id),
    isLive: (id: string) => sql.exec('SELECT 1 FROM calendar_presence WHERE session=?', id).toArray().length === 1,
    async wakeWorker(sessionId: string, lane: CalendarJobLane): Promise<CalendarWakeResult> {
      const row = await host.resolveSession(sessionId);
      if (!row) return 'terminal';
      const caller = host.caller(row.workspaceId, sessionId);
      const result = await host.session(caller).calendarWake(caller, true, lane);
      if (result && result !== 'unavailable' && result !== 'terminal') mark(sessionId, true);
      return result ?? 'unavailable';
    },
    workspaces: () => listed.workspaces,
    sessions: () => {
      const live = new Set(
        sql
          .exec<{ session: string }>('SELECT session FROM calendar_presence')
          .toArray()
          .map((row) => row.session),
      );
      return listed.sessions.map((entry) => ({ ...entry, live: live.has(entry.sessionId) }));
    },
    async create({ workspaceId, name, startedByOf, selection }) {
      const created = await host.createSession(workspaceId, name, startedByOf, selection);
      if (!created) throw new Error('This workspace cannot take another session.');
      routes.set(created.sessionId, workspaceId);
      if (selection) {
        const { caller, rpc } = target(created.sessionId);
        await rpc.calendarConfigure(caller, selection);
      }
      return created;
    },
    async wake(sessionId, workerOnly) {
      const { caller, rpc } = target(sessionId);
      if (workerOnly) await rpc.calendarWake(caller, true);
      else await rpc.calendarWake(caller);
      mark(sessionId, true);
    },
    async state(sessionId) {
      const { caller, rpc } = target(sessionId);
      return rpc.calendarState(caller);
    },
    async prompt(sessionId, text) {
      const { caller, rpc } = target(sessionId);
      // ponytail: this object waits on the open call until the turn ends, and is billed for that time. A settle
      // report from the session would let it sleep, but its waiting dispatch would not survive an eviction.
      return { settled: rpc.calendarPrompt(caller, text) };
    },
    async release(sessionId) {
      const { caller, rpc } = target(sessionId);
      const released = await rpc.calendarRelease(caller);
      if (released) mark(sessionId, false);
      return released;
    },
    async run(sessionId, event, occurrence) {
      const { caller, rpc } = target(sessionId);
      return rpc.calendarRun(caller, event, occurrence);
    },
    async cancel(sessionId, eventId) {
      const { caller, rpc } = target(sessionId);
      await rpc.calendarCancel(caller, eventId);
    },
  } satisfies CalendarCloudSessions;
  const authority = await createCalendarCloudAuthority({
    database: new DurableObjectDatabase(host.storage),
    hostId: host.hostId,
    sessionDirectory: SESSION_DIRECTORY,
    now: host.now,
    arm: (at) => host.arm(at),
    armWorker: host.armWorker?.bind(host),
    armRetention: host.armRetention?.bind(host),
    client: host.client,
    sessions,
    member: host.member,
    onError: (error) => host.onError(error),
  });
  const refused: CalendarCloudReply = { ok: false, error: 'This session cannot use that Calendar.', status: 403 };
  return {
    ...authority,
    refresh,
    async federated(operation, owner, input) {
      await refresh();
      return authority.federated(operation, owner, input);
    },
    async call(caller, request) {
      if (!(await listedSession(caller))) return refused;
      // Explicit listing APIs still require names and dormant targets, never for a wake or a write.
      if (['targets', 'list', 'page', 'ask'].includes(request.method)) listed = await host.directory();
      const { owner, method } = request;
      const allowed =
        owner.level === 'global'
          ? method === 'get' || method === 'getOccurrence'
          : owner.workspaceId === caller.workspaceId &&
            (owner.level === 'workspace' || owner.sessionId === caller.sessionId);
      return allowed ? authority.handle(request) : refused;
    },
    async presence(caller, live) {
      if (await listedSession(caller)) mark(caller.sessionId, live);
    },
  };
}

/** Owners without a host key (self-host, and the hosted app's org owners): cross-host events are refused at save. */
export const LOCAL_CALENDAR_CLIENT: PoFederationClient = {
  hostId: () => undefined,
  async saveGrant() {
    throw new Error('Cross-host events need a networked host.');
  },
  fire: async () => ({ ok: false, reason: 'unavailable', retryable: false }),
};
