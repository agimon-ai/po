import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { isReviewed, takeReview, withTarget } from '../calendarApproval';
import type { CalendarNamespaceOptions } from './type';

export const CALENDAR_EVENT_TYPES = `type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * tz defaults to the person's timezone (see the system prompt); name another IANA zone only when they do.
 * once.at: local wall time in tz like '2026-05-01T09:00' (preferred), or future epoch ms.
 * interval: 30 to 3600 seconds. cron: five fields, read in tz.
 * randomDelaySeconds: optional integer 0 to 3600, strictly less than the interval. Cron delay ends before the next tick.
 */
type CalendarSchedule =
  | { kind: 'once'; at: string | number; tz?: string; randomDelaySeconds?: number }
  | { kind: 'interval'; seconds: number; randomDelaySeconds?: number }
  | { kind: 'cron'; expr: string; tz?: string; randomDelaySeconds?: number };

/** Omitted ids are filled from this session: newSession uses its workspace, existingSession is this session. */
type CalendarTarget =
  | { kind: 'newSession'; cwd: string; workspaceId?: string }
  | { kind: 'existingSession'; sessionId?: string };

/** The agent setup a new-session fire starts with. Omitted axes use the workspace defaults. */
interface CalendarAssignment { profile?: string; domains?: string[]; preset?: string; modes?: string[] }
/** A repository workflow key from workflow.list(). prompt is the launch override. */
interface CalendarWorkflow { key: string; inputs?: Record<string, string>; prompt?: string }
/** A launcher from calendar.loopList() with supportsActions, input checked against its schema. */
interface CalendarAction { launcherId: string; input: Record<string, Json> }

/** Central scheduling policy. The host supplies authorization and setup identity. */
interface CalendarCentralPolicy { portable?: boolean; pendingExpiryMs?: number; visibility?: 'private' | 'shared' }
/** Exactly one of prompt, workflow or action. workflow and assignment need a newSession target. */
interface CalendarDraft {
  title: string;
  schedule: CalendarSchedule;
  target: CalendarTarget;
  prompt?: string;
  workflow?: CalendarWorkflow;
  action?: CalendarAction;
  assignment?: CalendarAssignment;
  centralJob?: CalendarCentralPolicy;
}

/** Omission keeps a field; null clears an optional one. */
interface CalendarPatch {
  title?: string;
  schedule?: CalendarSchedule;
  target?: CalendarTarget;
  prompt?: string | null;
  workflow?: CalendarWorkflow | null;
  action?: CalendarAction | null;
  assignment?: CalendarAssignment | null;
  centralJob?: CalendarCentralPolicy;
}

interface CalendarEvent extends CalendarDraft {
  owner: CalendarOwner;
  homeHostId: string;
  createdBy?: { hostId: string; workspaceId?: string; personKey?: string; sessionId: string; profile?: string };
  peerTitleSafe?: true;
  assistantFollowUp?: true;
  nominalDueAt?: number;
  centralJob?: CalendarCentralPolicy & {
    origin: { hostId: string; owner: CalendarOwner; principal?: { issuer: string; subject: string }; workspaceId?: string };
    lane: { securityScope: string; setupDigest: string; targetHostId?: string };
  };
  id: string;
  revision: number;
  status: 'active' | 'paused' | 'cancelled' | 'done';
  pauseReason?: string;
  /** Set on plugin-managed events. Those cannot be updated; pause, resume, runNow and cancel still work. */
  source?: { packageName: string; externalId: string };
  nextDueAt: number | null;
  createdAt: number;
  updatedAt: number;
}

type CalendarStatus = CalendarEvent['status'];
interface CalendarListOptions {
  cursor?: string;
  limit?: number;
  status?: CalendarStatus | 'open';
  workspaceId?: string;
  sessionId?: string;
  kind?: 'once' | 'interval' | 'cron';
  /** Case-insensitive search over title, prompt, workflow key, run session and workspace. A peer busy row matches only its shown title. */
  q?: string;
  ownerLevel?: CalendarOwner['level'];
  /** Next run in [from, to): epoch ms or ISO time with an offset, like '2026-12-01T00:00+11:00'. Events with no next run are left out. */
  from?: number | string;
  to?: number | string;
}
interface CalendarBusyEvent {
  view: 'busy';
  id: string;
  title: string;
  nextDueAt: number | null;
  status: CalendarStatus;
  schedule: string;
  owner: { sessionId: string; name: string };
}
interface CalendarEventPage {
  events: (CalendarBusyEvent | (CalendarEvent & { view: 'full'; scheduleLabel: string }))[];
  cursor?: string;
}
type CalendarOwner =
  | { level: 'global'; principal?: { issuer: string; subject: string } }
  | { level: 'workspace'; workspaceId: string; hostId?: string }
  | { level: 'session'; workspaceId: string; sessionId: string; hostId?: string };`;

const DECLARATIONS = `${CALENDAR_EVENT_TYPES}

interface CalendarOccurrence {
  id: string;
  eventId: string;
  revision: number;
  dueAt: number;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'interrupted' | 'blocked';
  skippedCount: number;
  skipUntil?: number;
  sessionId?: string;
  /** 'busy' when an earlier run of the event was still queued or running. */
  error?: string;
  workflowRun?: { runId: string; [key: string]: Json };
  summary?: string;
  createdAt: number;
  updatedAt: number;
  centralJob?: { phase: 'pending' | 'reserved' | 'started' | 'settled' | 'expired' | 'cancelled' | 'unknown'; sequence: number; expiresAt: number };
}

interface LoopLauncher {
  id: string;
  source: string;
  label: string;
  description?: string;
  inputSchema?: Record<string, Json>;
  actionInputSchema?: Record<string, Json>;
  /** True when calendar.create can use it as an action. */
  supportsActions?: boolean;
}

interface LoopInstance {
  instanceId: string;
  launcherId: string;
  launcherLabel: string;
  label?: string;
  detail?: string;
  state: 'starting' | 'running' | 'stopping';
  startedAt?: string;
}

declare const calendar: {
  /** Home coordinator only. INCOMPLETE: complete is false and hosts is this host only, not every host the person owns. */
  hosts(): Promise<{ complete: boolean; hosts: { hostId: string; local: boolean }[]; remote: { available: boolean; missing?: string } }>;
  /** Another owned host, only when hosts() lists it. Always asks the person for that host, event and revision. Never falls back to this host. */
  hostUpdate(hostId: string, id: string, patch: CalendarPatch): Promise<CalendarEvent>;
  /** pause, resume or cancel on another owned host. Run now is never available there. */
  hostAction(hostId: string, id: string, action: 'pause' | 'resume' | 'cancel'): Promise<CalendarEvent>;
  /** Page through your events, peer busy times, or the events you coordinate, filtered by status, kind, ownerLevel, next-run range or q. Pass cursor with the same filters for the next page. Home coordinator only: hostId names this host; another host is refused. */
  list(options?: CalendarListOptions & { hostId?: string }): Promise<CalendarEventPage>;
  create(draft: CalendarDraft): Promise<CalendarEvent>;
  /** Always asks the person. Refused for plugin-managed events. A coordinator may change events it can list; the person reviews the owner too. */
  update(id: string, patch: CalendarPatch): Promise<CalendarEvent>;
  /** Your own events run at once. A coordinator's cancel, pause and resume on another session's event ask the person first. */
  cancel(id: string): Promise<CalendarEvent>;
  pause(id: string): Promise<CalendarEvent>;
  resume(id: string): Promise<CalendarEvent>;
  /** Fires now. Throws when an earlier run is still going; that run is recorded as skipped busy. Not available on another session's event. */
  runNow(id: string): Promise<CalendarEvent>;
  /** Newest runs first, a page at a time. Pass the returned cursor for the next page. */
  history(id: string, cursor?: string): Promise<{ occurrences: CalendarOccurrence[]; cursor?: string }>;
  /** po.default {prompt, intervalSeconds} and po.cron {prompt, cron, timezone?} become durable events; others start session-local loops. */
  loopStart(request: { launcherId: string; input: Record<string, Json> }): Promise<LoopInstance | undefined>;
  loopList(): Promise<{ launchers: LoopLauncher[]; instances: LoopInstance[] }>;
  loopStop(request: { instanceId: string; reason?: string }): Promise<{ stopped: boolean }>;
};`;

const RUN_DISPOSED = 'Calendar namespace run is disposed.';
const detached = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

/** The card name a member's call is drawn with: the direct tool where one exists, otherwise a card-only name. */
const CARD_TOOLS: Record<string, string> = {
  create: 'calendar_schedule',
  list: 'calendar_list',
  hosts: 'calendar',
  update: 'calendar_update',
  cancel: 'calendar_cancel',
  pause: 'calendar_pause',
  resume: 'calendar_resume',
  runNow: 'calendar_run_now',
  history: 'calendar_history',
  hostUpdate: 'calendar_update',
  hostAction: 'calendar',
  loopStart: 'loop_start',
  loopList: 'loop_list',
  loopStop: 'loop_stop',
};
const POSITIONAL: Record<string, readonly string[]> = {
  update: ['id', 'patch'],
  hostUpdate: ['hostId', 'id', 'patch'],
  hostAction: ['hostId', 'id', 'action'],
  cancel: ['id'],
  pause: ['id'],
  resume: ['id'],
  runNow: ['id'],
  history: ['id', 'cursor'],
};

/** A member's arguments as the named object its tool takes. */
function recordedArgs(member: string, args: readonly unknown[]): Record<string, unknown> {
  const names = POSITIONAL[member];
  const value = names
    ? Object.fromEntries(names.flatMap((key, index) => (args[index] === undefined ? [] : [[key, args[index]]])))
    : args[0];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  try {
    return detached(value) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function eventId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256) throw new Error('Provide the Calendar event id.');
  return value;
}

/** This session's Calendar operations and role-scoped listing. */
export function createCalendarNamespace(options: CalendarNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'calendar',
    access: {
      childScope: 'session-only',
      caller: 'main',
      effect: 'write',
      members: {
        hosts: { forkReadonly: true, effect: 'read' },
        list: { forkReadonly: true, effect: 'read' },
        history: { forkReadonly: true, effect: 'read' },
        loopList: { forkReadonly: true, effect: 'read' },
      },
    },
    summary:
      'Page scheduled events with calendar.list and coordinate around peer busy times. Use calendar.create/update/cancel/pause/resume/runNow/history for durable prompt, workflow and action schedules; loopStart/loopList/loopStop for recurring launchers.',
    declarations: DECLARATIONS,
    portable: true,
    approval: {
      create: options.approval.create,
      update: options.approval.update,
      cancel: options.approval.cancel,
      pause: options.approval.pause,
      resume: options.approval.resume,
      runNow: options.approval.runNow,
      loopStart: options.approval.loopStart,
      hostUpdate: options.approval.hostUpdate,
      hostAction: options.approval.hostAction,
    },
    bind(run) {
      const signal = options.signal ? AbortSignal.any([run.signal, options.signal]) : run.signal;
      if (run.sessionId !== options.sessionId) throw new Error('Calendar namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const call = async <T>(work: () => Promise<T>): Promise<T> => {
        signal.throwIfAborted();
        if (disposed) throw new Error(RUN_DISPOSED);
        options.assertAvailable();
        const value = await work();
        signal.throwIfAborted();
        if (disposed) throw new Error(RUN_DISPOSED);
        options.assertAvailable();
        return detached(value);
      };
      const { operations } = options;
      const isForkReadonly = (run.caller as string) === 'fork-readonly';
      const members: Record<string, unknown> = Object.create(null);
      members.list = (input?: unknown) => call(() => operations.list(input));
      members.hosts = () => call(() => operations.hosts());
      members.history = (id: unknown, cursor?: unknown) =>
        call(() => {
          if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 256))
            throw new Error('A history cursor is the string a previous page returned.');
          return operations.history(eventId(id), cursor);
        });
      members.loopList = () => call(() => operations.loopList());
      if (!isForkReadonly) {
        // A gated member runs only with the review the person saw; a legacy call without it fails closed.
        members.create = (...args: unknown[]) =>
          call(async () => {
            // No caller marker is trusted: a fresh host read decides whether an assistant may create its own event.
            const self =
              !isReviewed(args, false) && args.length === 1 ? await options.approval.selfCreate(args[0]) : undefined;
            if (self) return operations.create(self);
            return operations.create(withTarget(takeReview(args, false).args[0], options));
          });
        members.update = (...args: unknown[]) =>
          call(async () => {
            // No caller marker is trusted: a fresh host read decides whether an assistant may change its own event.
            const self =
              !isReviewed(args, false) && args.length === 2
                ? await options.approval.selfOperation(eventId(args[0]), args[1])
                : undefined;
            if (self?.patch) return operations.update(eventId(args[0]), self.patch, self.revision);
            const { args: reviewed, review } = takeReview(args, false);
            const id = eventId(reviewed[0]);
            if (typeof review.revision !== 'number') throw new Error('Its review details are missing. Nothing ran.');
            // update(id, patch) only: an extra argument such as a hostId must never apply to this host by accident.
            if (reviewed.length !== 2)
              throw new Error('Update takes an id and a patch; another host is not reachable. Nothing ran.');
            // Another owner's event never inherits this session's target ids.
            return operations.update(
              id,
              review.owner ? reviewed[1] : withTarget(reviewed[1], options),
              review.revision,
              review,
            );
          });
        // Own events run as called. Another owner's event arrives only with the review its approval saved.
        const act =
          (action: 'cancel' | 'pause' | 'resume' | 'run-now') =>
          (...args: unknown[]) =>
            call(async () => {
              if (!isReviewed(args, false)) {
                if (args.length !== 1) throw new Error('Provide the Calendar event id.');
                const id = eventId(args[0]);
                const self = action === 'run-now' ? undefined : await options.approval.selfOperation(id);
                return operations.action(id, action, self && { revision: self.revision });
              }
              const { args: reviewed, review } = takeReview(args, false);
              if (reviewed.length !== 1)
                throw new Error('Provide only the Calendar event id; another host is not reachable. Nothing ran.');
              return operations.action(eventId(reviewed[0]), action, review);
            });
        members.cancel = act('cancel');
        members.pause = act('pause');
        members.resume = act('resume');
        members.runNow = act('run-now');
        members.hostUpdate = (...args: unknown[]) =>
          call(async () => {
            const { args: reviewed, review } = takeReview(args, false);
            if (reviewed.length !== 3 || typeof reviewed[0] !== 'string')
              throw new Error('Provide a host id, an event id and a patch. Nothing ran.');
            return operations.hostUpdate(reviewed[0], eventId(reviewed[1]), reviewed[2], review);
          });
        members.hostAction = (...args: unknown[]) =>
          call(async () => {
            const { args: reviewed, review } = takeReview(args, false);
            if (reviewed.length !== 3 || typeof reviewed[0] !== 'string')
              throw new Error('Provide a host id, an event id and an action. Nothing ran.');
            if (!['pause', 'resume', 'cancel'].includes(String(reviewed[2])))
              throw new Error('Only pause, resume and cancel are available on another host. Nothing ran.');
            return operations.hostAction(reviewed[0], eventId(reviewed[1]), reviewed[2] as 'pause', review);
          });
        members.loopStart = (...args: unknown[]) =>
          call(() => operations.loopStart(takeReview(args, false).args[0], signal));
        members.loopStop = (request: unknown) => call(() => operations.loopStop(request));
      }
      // Every call is reported to exec, which draws it with the matching Calendar tool card.
      for (const [name, member] of Object.entries(members)) {
        const invoke = member as (...args: unknown[]) => Promise<unknown>;
        members[name] = async (...args: unknown[]) => {
          const started = Date.now();
          const base = {
            name: `calendar.${name}`,
            tool: CARD_TOOLS[name] ?? 'calendar',
            args: recordedArgs(name, args),
          };
          try {
            const value = await invoke(...args);
            run.record?.({
              ...base,
              ok: true,
              ms: Date.now() - started,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(value ?? null, null, 2),
                  },
                ],
                details: value,
              },
            });
            return value;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            run.record?.({
              ...base,
              ok: false,
              ms: Date.now() - started,
              error: message,
              result: { content: [{ type: 'text', text: message }] },
            });
            throw error;
          }
        };
      }
      return members;
    },
  };
}
