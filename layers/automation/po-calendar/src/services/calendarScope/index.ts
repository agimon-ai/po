import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import {
  canonicalCalendarJson,
  mergeCalendarEvent,
  parseCalendarEventPatch,
  parseCalendarEventInput,
  validateCalendarExecution,
} from '../../schemas/calendar';
import {
  parseCalendarAsk,
  parseCalendarDraft,
  parseCalendarListFilters,
  parseCalendarListInput,
  parseCalendarRemoteGrant,
} from '../../schemas/calendarApi';
import type {
  CalendarAction,
  CalendarEvent,
  CalendarEventDraft,
  CalendarOwner,
  CalendarSchedule,
  CalendarTarget,
} from '../../types/calendar';
import type { CalendarBusyEvent, CalendarListView } from '../../types/calendarApi';
import {
  CALENDAR_AUDIT_PRODUCER,
  calendarAuditMutationKey,
  calendarAuditResource,
  recordCalendarAudit,
} from '../calendarAudit';
import { delayMs, describeCron, nextDue, firstDue, nextLocalDay, validateSchedule } from '../calendarSchedule';
import type { CalendarScope, CalendarScopeOptions } from './type';

type Listed = CalendarListView['events'][number] & { projectedDueAt: number };

const MAX_RANGE_DAYS = 62;
const MAX_RANGE_MS = MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 200;
export function sameCalendarOwner(left: CalendarOwner, right: CalendarOwner): boolean {
  return (
    left.level === right.level &&
    ((left.level === 'global' &&
      right.level === 'global' &&
      canonicalCalendarJson(left.principal) === canonicalCalendarJson(right.principal)) ||
      (left.level !== 'global' &&
        right.level !== 'global' &&
        left.workspaceId === right.workspaceId &&
        left.hostId === right.hostId &&
        (left.level !== 'session' || (right.level === 'session' && left.sessionId === right.sessionId))))
  );
}
/** The one visibility rule: what an owner's scope may read. Catalogue pages and coordinator reach both use it. */
export function calendarVisible(owner: CalendarOwner, event: CalendarEvent): boolean {
  // An unclaimed host has no principal, so it sees only shared central jobs, never another principal's private one.
  if (owner.level === 'global' && event.centralJob) {
    const principal =
      event.centralJob.origin.principal ?? (event.owner.level === 'global' ? event.owner.principal : undefined);
    return (
      event.centralJob.visibility === 'shared' ||
      (!!principal && !!owner.principal && canonicalCalendarJson(principal) === canonicalCalendarJson(owner.principal))
    );
  }
  return (
    (owner.level === 'global' &&
      (event.owner.level !== 'global' || !owner.principal || sameCalendarOwner(owner, event.owner))) ||
    sameCalendarOwner(owner, event.owner) ||
    (owner.level === 'workspace' &&
      event.owner.level === 'session' &&
      owner.workspaceId === event.owner.workspaceId &&
      owner.hostId === event.owner.hostId)
  );
}
export function createCalendarScope({
  owner,
  store,
  scheduler,
  directory,
  validateAction,
  validateAssignment,
  abort,
  startChange,
  creator,
  client,
  central,
  auditTrail,
  invocation,
  now = Date.now,
}: CalendarScopeOptions): CalendarScope {
  const reportAudit = async (
    action: 'create' | 'update' | 'cancel',
    event: CalendarEvent,
    caller?: import('@agimon-ai/po-core/packageApi').PoApiCaller | null,
  ) => {
    if (!auditTrail) return;
    await recordCalendarAudit(
      auditTrail,
      {
        resource: await calendarAuditResource(event),
        action,
        producer: CALENDAR_AUDIT_PRODUCER,
        mutationKey: calendarAuditMutationKey(action, event.id, event.revision),
        revisionRef: String(event.revision),
        ...(caller !== undefined ? { caller } : {}),
      },
      invocation,
    );
  };
  const visible = (event: CalendarEvent): boolean => calendarVisible(owner, event);
  const owned = async (id: string): Promise<CalendarEvent> => {
    const event = await store.get(id);
    if (!event || !visible(event))
      throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
    if (!sameCalendarOwner(owner, event.owner))
      throw new CalendarRequestError({ message: 'Change this event through its owning level.', status: 403 });
    // Pausing a finished event would otherwise reopen it through resume.
    if (event.status === 'cancelled' || event.status === 'done')
      throw new CalendarRequestError({
        message: `This event is ${event.status} and can no longer change.`,
        status: 409,
      });
    return event;
  };
  const createdByOf = async () => {
    const made = await creator?.();
    return made ? { createdBy: { hostId: store.hostId, ...made } } : {};
  };
  const remote = (target: CalendarTarget) => !!target.hostId && target.hostId !== store.hostId;
  const validateTarget = async (target: CalendarTarget): Promise<void> => {
    if (remote(target)) {
      if (!client?.hostId())
        throw new CalendarRequestError({ message: 'Cross-host events need a networked host.', status: 409 });
      if (owner.level === 'session' && target.kind === 'existingSession' && target.sessionId !== owner.sessionId)
        throw new CalendarRequestError({
          message: 'A session event can only drive its own existing session.',
          status: 403,
        });
      if (owner.level !== 'global' && target.kind === 'newSession' && target.workspaceId !== owner.workspaceId)
        throw new CalendarRequestError({ message: 'The target is outside this workspace.', status: 403 });
      return;
    }
    const workspaceId =
      target.kind === 'newSession'
        ? target.workspaceId
        : directory.resolveSession
          ? (await directory.resolveSession(target.sessionId))?.workspaceId
          : [...directory.sessions(), ...directory.dormant()].find((entry) => entry.sessionId === target.sessionId)
              ?.workspaceId;
    if (!workspaceId)
      throw new CalendarRequestError({ message: 'The target session is no longer available.', status: 400 });
    if (owner.level !== 'global' && workspaceId !== owner.workspaceId)
      throw new CalendarRequestError({ message: 'The target is outside this workspace.', status: 403 });
    if (target.kind === 'existingSession' && owner.level === 'session' && target.sessionId !== owner.sessionId)
      throw new CalendarRequestError({
        message: 'A session event can only drive its own existing session.',
        status: 403,
      });
    if (target.kind === 'newSession') {
      const workspace = directory.resolveWorkspace
        ? await directory.resolveWorkspace(workspaceId)
        : directory.workspaces().find((entry) => entry.id === workspaceId && entry.active);
      if (!workspace) throw new CalendarRequestError({ message: 'Choose an available workspace.', status: 400 });
      if (!directory.validateCwd)
        throw new CalendarRequestError({ message: 'This host cannot validate a session directory.', status: 409 });
      await directory.validateCwd(target);
    }
  };
  const parse = <T>(read: () => T): T => {
    try {
      return read();
    } catch (error) {
      throw new CalendarRequestError({ message: error instanceof Error ? error.message : String(error), status: 400 });
    }
  };
  // The store's atomic guard throws plain errors; a refused revision or owner is a conflict, not a server fault.
  const guarded = async <T>(write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      if (error instanceof Error && /changed after it was reviewed|now belongs to someone else/.test(error.message))
        throw new CalendarRequestError({ message: error.message, status: 409 });
      throw error;
    }
  };
  const validateFuture = (schedule: CalendarSchedule) =>
    parse(() => {
      validateSchedule(schedule);
      if ((schedule.kind === 'once' && schedule.at <= now()) || firstDue(schedule, now()) === null)
        throw new Error('Choose a schedule with a future run.');
    });
  const checkAssignment = async ({ centralJob: _policy, ...event }: CalendarEventDraft) => {
    try {
      await validateAssignment?.(event);
    } catch (error) {
      throw new CalendarRequestError({ message: error instanceof Error ? error.message : String(error), status: 400 });
    }
  };
  const checkAction = async (action: CalendarAction) => {
    if (!validateAction)
      throw new CalendarRequestError({ message: 'Use a Calendar session with this action installed.', status: 409 });
    try {
      await validateAction(action);
    } catch (error) {
      throw new CalendarRequestError({ message: error instanceof Error ? error.message : String(error), status: 400 });
    }
  };
  const draftOf = (input: unknown) => {
    const draft = parse(() => parseCalendarDraft(input));
    validateFuture(draft.schedule);
    return draft;
  };
  /** The workspace each event runs in: its owner's, else its target's. Build once per request. */
  const eventWorkspaces = () => {
    // Live entries win over dormant ones for the same session.
    const bySession = new Map<string, string | undefined>(
      [...directory.dormant(), ...directory.sessions()].map((entry) => [entry.sessionId, entry.workspaceId]),
    );
    return (event: CalendarEvent): string | undefined =>
      event.owner.level !== 'global'
        ? event.owner.workspaceId
        : event.target.kind === 'newSession'
          ? event.target.workspaceId
          : bySession.get(event.target.sessionId);
  };
  const scope: CalendarScope = {
    owner,
    async list(from, to, cursor, tz, filters = {}) {
      if (
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from < 0 ||
        to <= from ||
        to - from > MAX_RANGE_MS
      )
        throw new CalendarRequestError({ message: 'Choose a date range of at most 62 days.', status: 400 });
      if (tz !== undefined) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: tz });
        } catch {
          throw new CalendarRequestError({ message: 'Choose a valid timezone.', status: 400 });
        }
      }
      const { status, workspace, kind, q, limit = PAGE_SIZE } = parse(() => parseCalendarListFilters(filters));
      const after = cursor === undefined ? undefined : /^(\d+):(.+)$/.exec(cursor);
      if (after === null)
        throw new CalendarRequestError({ message: 'Use the cursor a previous page returned.', status: 400 });
      const inRange = (await store.list())
        .filter(visible)
        .map((event): CalendarListView['events'][number] => {
          const schedule = event.schedule;
          // The first run at or after `at`, delay included: an earlier tick may still land after `at`.
          const lag = (schedule.randomDelaySeconds ?? 0) * 1000;
          const fireOf = (nominal: number) => nominal + delayMs(schedule, nominal, event.id);
          const project = (at: number) => {
            if (schedule.kind === 'once') return fireOf(schedule.at) >= at ? fireOf(schedule.at) : null;
            let nominal: number | null;
            if (schedule.kind === 'cron') nominal = nextDue(schedule, at - lag - 1);
            else {
              const step = schedule.seconds * 1000;
              const anchor = event.nominalDueAt ?? event.nextDueAt ?? event.updatedAt;
              nominal = anchor + Math.ceil((at - lag - anchor) / step) * step;
            }
            while (nominal !== null && fireOf(nominal) < at)
              nominal = schedule.kind === 'cron' ? nextDue(schedule, nominal) : nominal + schedule.seconds * 1000;
            return nominal === null ? null : fireOf(nominal);
          };
          const projectedDueAt =
            schedule.kind === 'once' ? fireOf(schedule.at) : project(Math.max(from, event.createdAt));
          if (projectedDueAt === null) return event;
          if (tz === undefined || event.status !== 'active' || projectedDueAt < from || projectedDueAt >= to)
            return { ...event, projectedDueAt };
          // With a timezone, also the first run of each local day in range, for day grids. Only active events repeat.
          const occurrences: number[] = [];
          for (
            let at: number | null = projectedDueAt;
            at !== null && at < to && occurrences.length <= MAX_RANGE_DAYS;
            at = project(nextLocalDay(at, tz))
          )
            occurrences.push(at);
          return { ...event, projectedDueAt, occurrences };
        })
        .filter(
          (event): event is Listed =>
            event.projectedDueAt !== undefined &&
            event.projectedDueAt >= from &&
            event.projectedDueAt < to &&
            event.createdAt < to,
        );
      const workspaceOf = eventWorkspaces();
      const names = new Map(directory.workspaces().map((entry) => [entry.id, entry.name]));
      const query = q?.trim().toLowerCase();
      const matched = inRange
        .filter((event) => {
          const runsIn = workspaceOf(event);
          if (workspace !== undefined && runsIn !== workspace) return false;
          if (
            status === 'open'
              ? event.status !== 'active' && event.status !== 'paused'
              : status !== undefined && event.status !== status
          )
            return false;
          if (kind !== undefined && event.schedule.kind !== kind) return false;
          const target = event.target.kind === 'existingSession' ? event.target.sessionId : undefined;
          return (
            !query ||
            [event.title, event.prompt, target, runsIn, runsIn && names.get(runsIn)].some((text) =>
              text?.toLowerCase().includes(query),
            )
          );
        })
        // Next run first. The id breaks ties, so a cursor resumes right after the last event served even when
        // that event has since changed or gone.
        .sort((a, b) => a.projectedDueAt - b.projectedDueAt || (a.id < b.id ? -1 : 1));
      const at = Number(after?.[1]);
      const rest = after
        ? matched.filter((event) => event.projectedDueAt > at || (event.projectedDueAt === at && event.id > after[2]!))
        : matched;
      const page = rest.slice(0, limit);
      const last = page.at(-1);
      return {
        events: page.map((event) =>
          event.schedule.kind === 'cron'
            ? {
                ...event,
                cronLabel: `${describeCron(event.schedule.expr, event.schedule.tz).compact.replace(' · ', ' ')} time`,
              }
            : event,
        ),
        ...(last && rest.length > limit ? { cursor: `${last.projectedDueAt}:${last.id}` } : {}),
        total: inRange.length,
        matched: matched.length,
      };
    },
    async page(input, includePeers = false) {
      const { cursor, limit, status, workspaceId, sessionId, kind, q, ownerLevel, from, to } = parse(() =>
        parseCalendarListInput(input),
      );
      const query = q?.trim().toLowerCase();
      const names = query ? new Map(directory.workspaces().map((entry) => [entry.id, entry.name])) : undefined;
      const peers = includePeers && owner.level === 'session';
      if (owner.level !== 'global' && workspaceId !== undefined && workspaceId !== owner.workspaceId)
        throw new CalendarRequestError({ message: 'This filter is outside your scope.', status: 403 });
      if (owner.level === 'session' && sessionId !== undefined && sessionId !== owner.sessionId && !peers)
        throw new CalendarRequestError({ message: 'This filter is outside your scope.', status: 403 });
      const after = cursor?.slice('event:'.length);
      if (cursor !== undefined && (!cursor.startsWith('event:') || !after))
        throw new CalendarRequestError({ message: 'Use the cursor a previous page returned.', status: 400 });
      const workspaceOf = eventWorkspaces();
      const peer = (event: CalendarEvent) =>
        peers &&
        owner.level === 'session' &&
        event.owner.level === 'session' &&
        owner.workspaceId === event.owner.workspaceId &&
        owner.hostId === event.owner.hostId;
      const sessionName = (id: string) =>
        directory
          .sessions()
          .find((entry) => entry.sessionId === id)
          ?.name?.trim() ||
        directory
          .dormant()
          .find((entry) => entry.sessionId === id)
          ?.name?.trim() ||
        'Workspace session';
      const readable = (schedule: CalendarSchedule): string => {
        if (schedule.kind === 'interval') return `Every ${schedule.seconds}s`;
        // The wall time in the event's own zone, so a reader never takes UTC for local time.
        if (schedule.kind === 'once')
          return `Once at ${new Intl.DateTimeFormat('sv-SE', { timeZone: schedule.tz, dateStyle: 'short', timeStyle: 'short' }).format(schedule.at)} (${schedule.tz})`;
        try {
          return describeCron(schedule.expr, schedule.tz).full;
        } catch {
          return `Cron ${schedule.expr} (${schedule.tz})`;
        }
      };
      const matched = (await store.list())
        .map((event) => ({ event, full: visible(event) }))
        .filter(({ event, full }) => {
          if (!full && !peer(event)) return false;
          if (
            status === 'open'
              ? event.status !== 'active' && event.status !== 'paused'
              : status !== undefined && event.status !== status
          )
            return false;
          if (workspaceId !== undefined && workspaceOf(event) !== workspaceId) return false;
          if (sessionId !== undefined && !(event.owner.level === 'session' && event.owner.sessionId === sessionId))
            return false;
          if (kind !== undefined && event.schedule.kind !== kind) return false;
          if (ownerLevel !== undefined && event.owner.level !== ownerLevel) return false;
          if (from !== undefined || to !== undefined) {
            const due = event.nextDueAt;
            if (due === null || (from !== undefined && due < from) || (to !== undefined && due >= to)) return false;
          }
          if (query) {
            const runsIn = workspaceOf(event);
            const target = event.target.kind === 'existingSession' ? event.target.sessionId : undefined;
            // A peer's busy row is searched only on the title it shows, so search never reveals what it does.
            const searched = full
              ? [event.title, event.prompt, event.workflow?.key, target, runsIn, runsIn && names?.get(runsIn)]
              : [event.peerTitleSafe ? event.title : 'Scheduled event'];
            if (!searched.some((text) => text?.toLowerCase().includes(query))) return false;
          }
          return after === undefined || event.id > after;
        })
        .sort((a, b) => (a.event.id < b.event.id ? -1 : 1));
      const slice = matched.slice(0, limit);
      return {
        events: slice.map(({ event, full }) =>
          full
            ? { ...event, view: 'full' as const, scheduleLabel: readable(event.schedule) }
            : ({
                view: 'busy',
                id: event.id,
                title: event.peerTitleSafe ? event.title : 'Scheduled event',
                nextDueAt: event.nextDueAt,
                status: event.status,
                schedule: readable(event.schedule),
                owner: {
                  sessionId: (event.owner as { sessionId: string }).sessionId,
                  name: sessionName((event.owner as { sessionId: string }).sessionId),
                },
              } satisfies CalendarBusyEvent),
        ),
        ...(matched.length > limit ? { cursor: `event:${slice.at(-1)!.event.id}` } : {}),
      };
    },
    async listOwned() {
      return (await store.list()).filter((event) => sameCalendarOwner(owner, event.owner));
    },
    async create(input, caller) {
      const envelope =
        input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      const { grant, destinationHostId, ...body } = envelope;
      if (destinationHostId !== undefined && destinationHostId !== store.hostId)
        throw new CalendarRequestError({ message: 'Write destination does not match this host.', status: 400 });
      const draft = draftOf(body);
      await validateTarget(draft.target);
      if (remote(draft.target)) {
        if (!draft.prompt || draft.workflow || draft.action || draft.assignment)
          // ponytail: remote execution supports prompts only; upgrade with a typed remote executor.
          throw new CalendarRequestError({
            message: 'Cross-host events support prompt only, without workflow, action or assignment.',
            status: 400,
          });
        if (!grant)
          throw new CalendarRequestError({
            message: 'Cross-host events require a device-signed unattended grant.',
            status: 400,
          });
        if (owner.level === 'global' && draft.target.kind === 'existingSession')
          throw new CalendarRequestError({
            message: 'A remote existing-session event needs workspace ownership.',
            status: 400,
          });
      }
      await checkAssignment({ ...draft, owner });
      if (draft.action) await checkAction(draft.action);
      if (central?.enabled() && !remote(draft.target)) {
        const prepared = await central.prepare({ ...draft, owner }, grant);
        return (await central.call(
          'create',
          [
            {
              ...draft,
              ...(await createdByOf()),
              assignment: prepared.assignment,
              centralJob: prepared.centralJob,
            },
          ],
          caller,
        )) as CalendarEvent;
      }
      const consent = remote(draft.target)
        ? parse(() =>
            parseCalendarRemoteGrant(
              grant,
              store.hostId,
              draft.target.hostId!,
              owner.level !== 'global'
                ? owner.workspaceId
                : draft.target.kind === 'newSession'
                  ? draft.target.workspaceId
                  : '',
              now(),
            ),
          )
        : undefined;
      const requestedId = consent?.payload.constraints.eventId as string | undefined;
      if (requestedId && (await store.get(requestedId)))
        throw new CalendarRequestError({ message: 'Calendar event id already exists.', status: 409 });
      let event: CalendarEvent;
      try {
        event = await store.create(
          parseCalendarEventInput({
            ...draft,
            ...(await createdByOf()),
            owner,
          }),
          requestedId,
          consent ? (created) => client!.saveGrant(`${created.homeHostId}/${created.id}`, consent) : undefined,
        );
      } catch (error) {
        throw new CalendarRequestError({
          message: error instanceof Error ? error.message : String(error),
          status: error instanceof Error && error.message === 'Calendar event id already exists.' ? 409 : 400,
        });
      }
      await scheduler.changed();
      await reportAudit('create', event, caller);
      return event;
    },
    async update(id, input, expectedRevision, caller) {
      if (central?.enabled() && !(await store.get(id))) {
        // The central call has no revision guard, so a reviewed update never takes it.
        if (expectedRevision !== undefined)
          throw new CalendarRequestError({
            message: 'A reviewed update cannot change a central event. Nothing ran.',
            status: 409,
          });
        return (await central.call('update', [id, input], caller)) as CalendarEvent;
      }
      const current = await owned(id);
      if (current.source)
        throw new CalendarRequestError({
          message: `${current.source.packageName} manages this event. Pause, resume, run or cancel it instead.`,
          status: 403,
        });
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new CalendarRequestError({ message: 'Invalid calendar event patch', status: 400 });
      const { destinationHostId, ...fields } =
        input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      if (destinationHostId !== undefined && destinationHostId !== store.hostId)
        throw new CalendarRequestError({ message: 'Write destination does not match this host.', status: 400 });
      const patch = parse(() => parseCalendarEventPatch(fields));
      const candidate = mergeCalendarEvent(current, patch);
      parse(() => validateCalendarExecution(candidate));
      if (patch.schedule) validateFuture(patch.schedule);
      if (patch.target) await validateTarget(patch.target);
      if (remote(candidate.target)) {
        if (!remote(current.target) || candidate.target.hostId !== current.target.hostId)
          throw new CalendarRequestError({
            message: 'Create a new event with a grant to change its destination.',
            status: 400,
          });
        if (!candidate.prompt || candidate.workflow || candidate.action || candidate.assignment)
          throw new CalendarRequestError({ message: 'Cross-host events support prompt only.', status: 400 });
      }
      await checkAssignment(candidate);
      // An unchanged action stays editable from scopes that cannot check it.
      if (patch.action && canonicalCalendarJson(patch.action) !== canonicalCalendarJson(current.action))
        await checkAction(patch.action);
      const event = await guarded(() => store.update(id, patch, expectedRevision, current.owner));
      await scheduler.changed();
      await reportAudit(
        current.status !== 'cancelled' && event.status === 'cancelled' ? 'cancel' : 'update',
        event,
        caller,
      );
      return event;
    },
    async action(id, action, expectedRevision, caller) {
      if (central?.enabled() && !(await store.get(id))) {
        // The central call has no revision guard, so a reviewed action never takes it.
        if (expectedRevision !== undefined)
          throw new CalendarRequestError({
            message: 'A reviewed action cannot change a central event. Nothing ran.',
            status: 409,
          });
        return (await central.call('action', [id, action], caller)) as CalendarEvent;
      }
      const event = await owned(id);
      if (expectedRevision !== undefined && event.revision !== expectedRevision)
        throw new CalendarRequestError({
          message: 'Calendar event changed after it was reviewed. Nothing ran.',
          status: 409,
        });
      if (action === 'run-now') {
        // The scheduler has no revision guard, so a reviewed run-now is refused rather than run unguarded.
        if (expectedRevision !== undefined)
          throw new CalendarRequestError({
            message: 'Run now cannot be reviewed against a revision. Nothing ran.',
            status: 409,
          });
        await validateTarget(event.target);
        const occurrence = await scheduler.runNow(id);
        if (occurrence.state === 'skipped')
          throw new CalendarRequestError({
            message: 'An earlier run of this event is still going, so this one was skipped.',
            status: 409,
          });
        return (await store.get(id))!;
      }
      if (action === 'resume') await validateTarget(event.target);
      const updated = await guarded(() =>
        store.update(
          id,
          {
            status: action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled',
            pauseReason: action === 'pause' ? 'manual' : '',
          },
          expectedRevision,
          event.owner,
        ),
      );
      if (action === 'cancel') abort?.(id);
      await scheduler.changed();
      await reportAudit(action === 'cancel' ? 'cancel' : 'update', updated, caller);
      return updated;
    },
    async history(id, cursor) {
      if (central?.enabled() && !(await store.get(id)))
        return (await central.call('history', [id, cursor])) as Awaited<ReturnType<CalendarScope['history']>>;
      const event = await store.get(id);
      if (!event || !visible(event))
        throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
      const occurrences = await store.history(id, cursor, PAGE_SIZE + 1);
      const page = occurrences.slice(0, PAGE_SIZE);
      return {
        occurrences: page,
        ...(occurrences.length > PAGE_SIZE ? { cursor: page.at(-1)!.id } : {}),
      };
    },
    async ask(id, input) {
      const event = await owned(id);
      if (event.source)
        throw new CalendarRequestError({
          message: `${event.source.packageName} manages this event. Pause, resume, run or cancel it instead.`,
          status: 403,
        });
      const request = parse(() => parseCalendarAsk(input));
      if (!startChange)
        throw new CalendarRequestError({ message: 'Ask Po from the Calendar page on this host.', status: 409 });
      const target = event.target;
      const workspaceId = eventWorkspaces()(event);
      // Unlike a scheduled run, asking starts its own session, so a workspace whose sessions all sleep still qualifies.
      const workspace = directory.workspaces().find((entry) => entry.id === workspaceId);
      if (!workspace)
        throw new CalendarRequestError({ message: "This event's workspace is unavailable.", status: 409 });
      const { title, schedule, prompt, workflow, action, assignment, status } = event;
      return startChange({
        eventId: id,
        workspaceId: workspace.id,
        cwd: target.kind === 'newSession' ? target.cwd : workspace.path,
        name: `Change: ${title}`.slice(0, 80),
        prompt: [
          `The person asked, from the Calendar page, to change Calendar event ${id}:`,
          request,
          `The event now: ${JSON.stringify({ title, schedule, target, prompt, workflow, action, assignment, status })}`,
          `This session may change this one event. Use calendar.update('${id}', patch) for its title, schedule, target or prompt, and calendar.action('${id}', 'pause' | 'resume' | 'run-now' | 'cancel') otherwise. Ask before cancelling it. Then say what changed.`,
        ].join('\n\n'),
      });
    },
    async writeSourced(source, input, mode) {
      if (owner.level === 'global')
        throw new CalendarRequestError({ message: 'Plugins own events in a session or workspace.', status: 403 });
      const draft = draftOf(input);
      if (remote(draft.target))
        throw new CalendarRequestError({
          message: 'Plugin events need a local target until typed unattended consent is available.',
          status: 400,
        });
      await validateTarget(draft.target);
      await checkAssignment({ ...draft, owner });
      const current = (await store.list()).filter(
        (event) => event.source?.packageName === source.packageName && sameCalendarOwner(owner, event.owner),
      );
      const previous = current.find((event) => event.source?.externalId === source.externalId);
      if (draft.action && canonicalCalendarJson(draft.action) !== canonicalCalendarJson(previous?.action))
        await checkAction(draft.action);
      if (!previous && central?.enabled()) {
        const prepared = await central.prepare({ ...draft, owner });
        return (await central.call('writeSourced', [
          source,
          {
            ...draft,
            ...(await createdByOf()),
            assignment: prepared.assignment,
            centralJob: prepared.centralJob,
          },
          mode,
        ])) as CalendarEvent;
      }
      let written: Awaited<ReturnType<typeof store.writeSourced>>;
      try {
        written = await store.writeSourced(
          parseCalendarEventInput({
            ...draft,
            ...(await createdByOf()),
            owner,
          }),
          source,
          mode,
        );
      } catch (error) {
        throw new CalendarRequestError({
          message: error instanceof Error ? error.message : String(error),
          status: 409,
        });
      }
      if (written.changed) {
        await scheduler.changed();
        await reportAudit(previous ? 'update' : 'create', written.event);
      }
      return written.event;
    },
    async cancelSourced(source) {
      const existing = (await store.list()).find(
        (event) =>
          sameCalendarOwner(owner, event.owner) &&
          event.source?.packageName === source.packageName &&
          event.source.externalId === source.externalId,
      );
      if (!existing && central?.enabled())
        return (await central.call('cancelSourced', [source])) as CalendarEvent | undefined;
      const event = await store.cancelSourced(owner, source);
      if (event) {
        abort?.(event.id);
        await scheduler.changed();
        if (existing && existing.status !== 'cancelled' && event.status === 'cancelled') {
          await reportAudit('cancel', event);
        }
      }
      return event;
    },
    async listSourced(packageName) {
      return (await store.list()).filter(
        (event) => event.source?.packageName === packageName && sameCalendarOwner(owner, event.owner),
      );
    },
    async listVisibleSourced(packageName) {
      return (await store.list()).filter((event) => event.source?.packageName === packageName && visible(event));
    },
    targets() {
      // Every workspace is listed so owners show by name; only active ones accept new sessions.
      const workspaces = directory
        .workspaces()
        .filter((entry) => owner.level === 'global' || owner.workspaceId === entry.id);
      const live = directory.sessions();
      const liveIds = new Set(live.map((entry) => entry.sessionId));
      const sessions = [
        ...live.map((entry) => ({
          ...entry,
          name: entry.name?.trim() || entry.sessionId,
          asleep: false,
        })),
        ...directory
          .dormant()
          .filter((entry) => !liveIds.has(entry.sessionId))
          .map((entry) => ({ ...entry, asleep: true })),
      ]
        .filter(
          (entry) =>
            owner.level === 'global' ||
            (entry.workspaceId === owner.workspaceId &&
              (owner.level !== 'session' || entry.sessionId === owner.sessionId)),
        )
        .map(({ sessionId, workspaceId, name, asleep }) => ({
          sessionId,
          workspaceId,
          name,
          asleep,
        }));
      return { workspaces, sessions };
    },
  };
  return scope;
}
