import {
  PO_APPROVAL_TEXT_LIMITS,
  type PoApprovalDescription,
  type PoApprovalPolicy,
} from '@agimon-ai/po-core/approval';
import { formatMessage } from '@agimon-ai/po-core/locale';

import { parseCalendarEventInput, parseCalendarEventPatch } from '../../schemas/calendar';
import { parseCronLoop, parseIntervalLoop } from '../../schemas/loopTools';
import type { CalendarEvent, CalendarOwner } from '../../types/calendar';
import { describeCron, resolveScheduleInput, validateSchedule } from '../calendarSchedule';
import type { CalendarApproval, CalendarApprovalOptions, CalendarNames, CalendarReach, CalendarReview } from './type';

export type { CalendarApproval, CalendarApprovalOptions, CalendarReview } from './type';

const MARKER = 'calendarReview';
const VALUE = PO_APPROVAL_TEXT_LIMITS.value;
const TITLE: number = PO_APPROVAL_TEXT_LIMITS.title;
const DRAFT_KEYS = ['title', 'schedule', 'target', 'prompt', 'workflow', 'action', 'assignment', 'centralJob'];
const REVIEW_MISSING = 'its review details are missing, so it cannot run. Reject it and ask Po to request it again';

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Fills the ids a session already knows. Anything else passes to the scope as is. */
export function withTarget(value: unknown, options: { sessionId: string; workspaceId: string }): unknown {
  if (!isObj(value) || !isObj(value.target)) return value;
  const { target } = value;
  if (target.kind === 'newSession' && !('workspaceId' in target))
    return {
      ...value,
      target: { ...target, workspaceId: options.workspaceId },
    };
  if (target.kind === 'existingSession' && !('sessionId' in target))
    return { ...value, target: { ...target, sessionId: options.sessionId } };
  return value;
}

function fit(text: string, what: string, limit: number = VALUE): string {
  if (text.length > limit) throw new Error(`${what} is too long to show in full`);
  return text;
}

function assertKeys(value: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`it has fields that cannot be reviewed: ${unknown.join(', ')}`);
}

/** Strips the review marker from a replayed list, or fails closed when a legacy receipt has none. */
export function takeReview(args: readonly unknown[], single: boolean): { args: unknown[]; review: CalendarReview } {
  if (single) {
    const [input] = args;
    if (!isObj(input) || !isObj(input[MARKER])) throw new Error(REVIEW_MISSING);
    const { [MARKER]: marker, ...rest } = input;
    return { args: [rest], review: marker as CalendarReview };
  }
  const marker = args.at(-1);
  if (args.length < 2 || !isObj(marker) || !isObj(marker[MARKER])) throw new Error(REVIEW_MISSING);
  return { args: args.slice(0, -1), review: marker[MARKER] as CalendarReview };
}

function mark(args: unknown[], single: boolean, review: CalendarReview): unknown[] {
  if (single) return [{ ...(args[0] as Obj), [MARKER]: review }];
  return [...args, { [MARKER]: review }];
}

function rejectReserved(args: readonly unknown[]): void {
  if (args.some((arg) => isObj(arg) && MARKER in arg)) throw new Error(`${MARKER} is reserved`);
}

/** True when the last argument of a replayed list is a review marker. */
export function isReviewed(args: readonly unknown[], single: boolean): boolean {
  const marker = single ? args[0] : args.at(-1);
  return isObj(marker) && isObj(marker[MARKER]);
}

export function createCalendarApproval(options: CalendarApprovalOptions): CalendarApproval {
  // People recognise names, not ids; refreshed before each prompt is described, falling back to the id.
  let names: CalendarNames = { sessions: {}, workspaces: {} };
  const refreshNames = async () => {
    names = (await options.names?.().catch(() => undefined)) ?? names;
  };
  const sessionName = (id: string) => names.sessions[id] ?? id;
  const workspaceName = (id: string) => names.workspaces[id] ?? id;
  const t: NonNullable<CalendarApprovalOptions['translate']> = (key, fallback, vars) =>
    options.translate?.(key, fallback, vars) ?? formatMessage(fallback, vars);
  function when(at: number, tz: string): string {
    return new Intl.DateTimeFormat(options.personLocale?.() ?? 'en-AU', {
      timeZone: tz,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(at);
  }

  function describeSchedule(schedule: unknown): {
    full: string;
    compact?: string;
  } {
    if (!isObj(schedule)) throw new Error('the schedule is missing');
    if (schedule.kind === 'interval' && typeof schedule.seconds === 'number') {
      const { seconds } = schedule;
      const full =
        seconds === 3600
          ? t('calendar.approval.intervalHour', 'Every hour')
          : seconds % 3600 === 0
            ? t('calendar.approval.intervalHours', 'Every {count} hours', { count: seconds / 3600 })
            : seconds === 60
              ? t('calendar.approval.intervalMinute', 'Every minute')
              : seconds % 60 === 0
                ? t('calendar.approval.intervalMinutes', 'Every {count} minutes', { count: seconds / 60 })
                : t('calendar.approval.interval', 'Every {seconds} seconds', { seconds });
      return { full };
    }
    if (typeof schedule.tz !== 'string') throw new Error('the schedule has no time zone');
    if (schedule.kind === 'cron' && typeof schedule.expr === 'string') {
      const { full, compact } = describeCron(schedule.expr, schedule.tz, t, options.personLocale?.());
      return {
        full: fit(full, 'the schedule'),
        compact: fit(compact, 'the schedule'),
      };
    }
    if (schedule.kind === 'once' && typeof schedule.at === 'number')
      return { full: `${when(schedule.at, schedule.tz)} (${schedule.tz})` };
    throw new Error('the schedule cannot be shown');
  }

  function describeTarget(target: unknown, sessionId: string): string {
    if (!isObj(target)) throw new Error('the target is missing');
    const host =
      typeof target.hostId === 'string'
        ? t('calendar.approval.hostSuffix', ' on host {host}', { host: target.hostId })
        : '';
    if (target.kind === 'existingSession' && typeof target.sessionId === 'string')
      return target.sessionId === sessionId && !host
        ? t('calendar.approval.thisSession', 'This session')
        : fit(
            t('calendar.approval.session', 'Session {session}{host}', { session: sessionName(target.sessionId), host }),
            'the target',
          );
    if (target.kind === 'newSession' && typeof target.cwd === 'string' && typeof target.workspaceId === 'string')
      return fit(
        t('calendar.approval.newSession', 'A new session in {cwd} (workspace {workspace}){host}', {
          cwd: target.cwd,
          workspace: workspaceName(target.workspaceId),
          host,
        }),
        'the target',
      );
    throw new Error('the target cannot be shown');
  }

  /** Input values can steer the run and may hold secrets, and there is no safe projection of them yet. */
  function refuseInputs(value: unknown, what: string): void {
    if (isObj(value) && Object.keys(value).length > 0)
      throw new Error(
        `the ${what} inputs cannot be shown in full for approval. Put the details in the prompt, or use a ${what} without inputs`,
      );
  }

  type Detail = { label: string; value: string };

  /** The material, non-secret effect of a prompt, workflow or action: what starts, plus input names only. */
  function starts(draft: Obj): { details: Detail[]; content?: string } {
    const { prompt, workflow, action, assignment, centralJob } = draft;
    const details: Detail[] = [];
    let content: string | undefined;
    if (typeof prompt === 'string') {
      content = prompt;
      details.push({ label: t('calendar.approval.starts', 'Starts'), value: t('calendar.approval.prompt', 'Prompt') });
    }
    if (isObj(workflow) && typeof workflow.key === 'string') {
      details.push({
        label: t('calendar.approval.starts', 'Starts'),
        value: fit(
          t('calendar.approval.workflow', 'Workflow: {key} (runs its steps as configured)', { key: workflow.key }),
          'the workflow',
        ),
      });
      refuseInputs(workflow.inputs, 'workflow');
      if (typeof workflow.prompt === 'string') content = workflow.prompt;
    }
    if (isObj(action) && typeof action.launcherId === 'string') {
      details.push({
        label: t('calendar.approval.starts', 'Starts'),
        value: fit(
          t('calendar.approval.action', 'Action: {id} (its effects are not previewed)', { id: action.launcherId }),
          'the action',
        ),
      });
      refuseInputs(action.input, 'action');
    }
    if (isObj(assignment)) {
      const parts = ['profile', 'preset', 'domains', 'modes'].flatMap((key) =>
        assignment[key] === undefined
          ? []
          : [`${fieldLabels()[key]} ${[assignment[key]].flat().map(String).join(', ')}`],
      );
      if (parts.length)
        details.push({
          label: t('calendar.approval.setup', 'Setup'),
          value: fit(parts.join('; '), 'the setup'),
        });
    }
    if (isObj(centralJob))
      details.push({
        label: t('calendar.approval.centralJob', 'Central job'),
        value: fit(describeCentral(centralJob), 'the central job'),
      });
    return { details, ...(content === undefined ? {} : { content }) };
  }

  function describeCentral(job: Obj): string {
    const known = new Set(['portable', 'pendingExpiryMs', 'visibility']);
    const extra = Object.keys(job).filter((key) => !known.has(key));
    if (extra.length) throw new Error('the central scheduling policy cannot be shown');
    return (
      [
        typeof job.visibility === 'string' &&
          t('calendar.approval.visibility', 'visibility {visibility}', { visibility: job.visibility }),
        job.portable && t('calendar.approval.portable', 'portable'),
        typeof job.pendingExpiryMs === 'number' &&
          t('calendar.approval.expiry', 'expires after {ms} ms', { ms: job.pendingExpiryMs }),
      ]
        .filter(Boolean)
        .join(', ') || t('calendar.approval.defaultPolicy', 'default policy')
    );
  }

  function whose(owner: CalendarOwner): string {
    if (owner.level === 'session')
      return fit(
        t('calendar.approval.ownerSession', 'Session {session} (workspace {workspace})', {
          session: sessionName(owner.sessionId),
          workspace: workspaceName(owner.workspaceId),
        }),
        'the owner',
      );
    if (owner.level === 'workspace')
      return fit(
        t('calendar.approval.ownerWorkspace', 'Workspace {workspace}', { workspace: workspaceName(owner.workspaceId) }),
        'the owner',
      );
    return t('calendar.approval.thisHost', 'This host');
  }

  const actions = () =>
    ({
      cancel: {
        title: t('calendar.approval.cancel', 'Cancel'),
        summary: t('calendar.approval.cancelSummary', 'Cancel future runs of this scheduled event.'),
        change: t('calendar.approval.cancelChange', 'Cancels the event'),
      },
      pause: {
        title: t('calendar.approval.pause', 'Pause'),
        summary: t(
          'calendar.approval.pauseSummary',
          'Pause this scheduled event until it is resumed. Any run already in progress is left to finish.',
        ),
        change: t('calendar.approval.pauseChange', 'Pauses the event'),
      },
      resume: {
        title: t('calendar.approval.resume', 'Resume'),
        summary: t(
          'calendar.approval.resumeSummary',
          'Resume this scheduled event on its schedule. Any run already in progress is left to finish.',
        ),
        change: t('calendar.approval.resumeChange', 'Resumes the event'),
      },
      'run-now': {
        title: t('calendar.approval.runNow', 'Run now'),
        summary: t(
          'calendar.approval.runNowSummary',
          'Run this scheduled event now. If an earlier run is still going, it is left to finish and this new run is skipped.',
        ),
        change: t('calendar.approval.runNowChange', 'Runs the event once now'),
      },
    }) as const;

  const fieldLabels = (): Record<string, string> => ({
    title: t('calendar.approval.field.title', 'Title'),
    schedule: t('calendar.approval.field.schedule', 'Schedule'),
    target: t('calendar.approval.field.target', 'Target'),
    prompt: t('calendar.approval.field.prompt', 'Prompt'),
    workflow: t('calendar.approval.field.workflow', 'Workflow'),
    action: t('calendar.approval.field.action', 'Action'),
    assignment: t('calendar.approval.field.assignment', 'Setup'),
    centralJob: t('calendar.approval.field.centralJob', 'Central job'),
    profile: t('calendar.approval.field.profile', 'Profile'),
    preset: t('calendar.approval.field.preset', 'Preset'),
    domains: t('calendar.approval.field.domains', 'Domains'),
    modes: t('calendar.approval.field.modes', 'Modes'),
  });
  const fields = (keys: string[]) => keys.map((key) => fieldLabels()[key] ?? key).join(', ');
  const zone = () => options.personTimeZone();
  const schedule = (value: unknown) => resolveScheduleInput(value, zone());
  const withIds = (value: unknown) => withTarget(value, options);

  const normalizeCreate = (args: unknown[]): unknown[] => {
    if (args.length !== 1 || !isObj(args[0])) throw new Error('give one event');
    assertKeys(args[0], DRAFT_KEYS);
    const draft = withIds({
      ...args[0],
      schedule: schedule(args[0].schedule),
    }) as Obj;
    // The same checks Calendar applies when it stores the event.
    // centralJob here is a policy the host completes, not the stored form.
    const { centralJob: _policy, ...stored } = draft;
    const parsed = parseCalendarEventInput({
      ...stored,
      owner: {
        level: 'session',
        workspaceId: options.workspaceId,
        sessionId: options.sessionId,
      },
    });
    validateSchedule(parsed.schedule);
    return [draft];
  };
  const describeCreate = (args: unknown[]): PoApprovalDescription => {
    const draft = args[0] as Obj;
    const title = fit(typeof draft.title === 'string' ? draft.title : '', 'the title', TITLE);
    const { details, content } = starts(draft);
    const shown = describeSchedule(draft.schedule);
    const recurring = (draft.schedule as Obj).kind !== 'once';
    return {
      title,
      summary: recurring
        ? t(
            'calendar.approval.recurringSummary',
            'Run this work automatically on the schedule below, without asking again each time.',
          )
        : t('calendar.approval.onceSummary', 'Run this work once at the time below.'),
      details: [
        { label: t('calendar.approval.schedule', 'Schedule'), value: shown.full },
        ...(shown.compact === undefined
          ? []
          : [{ label: t('calendar.approval.atAGlance', 'At a glance'), value: shown.compact }]),
        {
          label: t('calendar.approval.runsIn', 'Runs in'),
          value: describeTarget(draft.target, options.sessionId),
        },
        ...details,
      ],
      ...(content === undefined ? {} : { content }),
    };
  };

  const normalizeLoop = (args: unknown[]): unknown[] => {
    if (args.length !== 1 || !isObj(args[0])) throw new Error('give a launcher and its input');
    const request = args[0];
    assertKeys(request, ['launcherId', 'instanceId', 'input']);
    if (request.launcherId !== 'po.default' && request.launcherId !== 'po.cron') return [request];
    if (request.launcherId === 'po.default') return [{ ...request, input: parseIntervalLoop(request.input) }];
    const parsed = parseCronLoop(request.input);
    const timezone = parsed.timezone ?? zone();
    if (typeof timezone !== 'string')
      throw new Error('the time zone is not known yet. Ask the person for it, then pass timezone');
    return [{ ...request, input: { ...parsed, timezone } }];
  };
  const describeLoop = (args: unknown[]): PoApprovalDescription => {
    const request = args[0] as Obj;
    const input = request.input as Obj;
    if (request.launcherId === 'po.default' || request.launcherId === 'po.cron') {
      const cron = request.launcherId === 'po.cron';
      const cronText = cron
        ? describeCron(String(input.cron), String(input.timezone), t, options.personLocale?.())
        : undefined;
      return {
        title: t('calendar.approval.startRecurring', 'Start a recurring event'),
        summary: t(
          'calendar.approval.loopSummary',
          'Run this prompt automatically on the schedule below. It keeps running after this session stops.',
        ),
        details: [
          {
            label: t('calendar.approval.schedule', 'Schedule'),
            value: cronText
              ? fit(cronText.full, 'the schedule')
              : t('calendar.approval.interval', 'Every {seconds} seconds', { seconds: String(input.intervalSeconds) }),
          },
          ...(cronText
            ? [
                {
                  label: t('calendar.approval.atAGlance', 'At a glance'),
                  value: fit(cronText.compact, 'the schedule'),
                },
              ]
            : []),
          {
            label: t('calendar.approval.runsIn', 'Runs in'),
            value: t('calendar.approval.thisSession', 'This session'),
          },
          { label: t('calendar.approval.starts', 'Starts'), value: t('calendar.approval.prompt', 'Prompt') },
        ],
        content: String(input.prompt),
      };
    }
    refuseInputs(input, 'launcher');
    return {
      title: t('calendar.approval.startLauncher', 'Start a session launcher'),
      summary: t(
        'calendar.approval.launcherSummary',
        'Start this launcher for the current session only. It does not create a saved event.',
      ),
      details: [
        {
          label: t('calendar.approval.schedule', 'Schedule'),
          value: t('calendar.approval.launcherSchedule', 'Runs now, only while this session is open'),
        },
        { label: t('calendar.approval.runsIn', 'Runs in'), value: t('calendar.approval.thisSession', 'This session') },
        {
          label: t('calendar.approval.starts', 'Starts'),
          value: fit(
            t('calendar.approval.launcher', 'Launcher: {id} (its effects are not previewed)', {
              id: String(request.launcherId),
            }),
            'the launcher',
          ),
        },
      ],
    };
  };

  const findEvent = async (id: unknown, updating = true): Promise<CalendarReach> => {
    const found = typeof id === 'string' ? await options.reach(id) : undefined;
    if (!found) throw new Error('that event is not one this session can change');
    if (updating && found.event.source) throw new Error('plugin-managed events cannot be updated');
    return found;
  };
  /** A coordinator's patch never inherits this session's ids: another owner's target must name its own. */
  const normalizeUpdate = (args: unknown[], cross = false): unknown[] => {
    const [id, patch] = args;
    if (args.length !== 2 || typeof id !== 'string' || !isObj(patch)) throw new Error('give an event id and a patch');
    assertKeys(patch, DRAFT_KEYS);
    const scheduled = 'schedule' in patch ? { ...patch, schedule: schedule(patch.schedule) } : patch;
    const next = cross ? scheduled : withIds(scheduled);
    const { centralJob: _policy, ...stored } = next as Obj;
    const parsed = parseCalendarEventPatch(stored);
    if (parsed.schedule) validateSchedule(parsed.schedule);
    return [id, next];
  };
  const normalizeToolUpdate = (args: unknown[], cross = false): unknown[] => {
    const [input] = args;
    if (args.length !== 1 || !isObj(input)) throw new Error('give an event id and a patch');
    assertKeys(input, ['id', 'patch']);
    const [id, patch] = normalizeUpdate([input.id, input.patch], cross);
    return [{ id, patch }];
  };
  const describeUpdate = async (
    args: unknown[],
    revision: number | undefined,
    owner?: CalendarOwner,
  ): Promise<PoApprovalDescription> => {
    const { event } = await findEvent(args[0]);
    if (event.revision !== revision) throw new Error('the event changed while this request was being prepared');
    const patch = args[1] as Obj;
    const changed = Object.keys(patch);
    if (!changed.length) throw new Error('the patch changes nothing');
    const left = DRAFT_KEYS.filter((key) => key in event && !changed.includes(key));
    const { details, content } = starts(patch);
    const clears = changed.filter((key) => patch[key] === null);
    const first: Detail =
      patch.schedule === undefined
        ? {
            label: t('calendar.approval.change', 'Change'),
            value: fit(t('calendar.approval.updates', 'Updates {fields}', { fields: fields(changed) }), 'the change'),
          }
        : {
            label: t('calendar.approval.schedule', 'Schedule'),
            value: fit(
              t('calendar.approval.previous', '{value}, was {previous}', {
                value: describeSchedule(patch.schedule).full,
                previous: describeSchedule(event.schedule).full,
              }),
              'the schedule change',
            ),
          };
    return {
      title: fit(t('calendar.approval.changeTitle', 'Change: {title}', { title: event.title }), 'the title', TITLE),
      summary: t('calendar.approval.updateSummary', 'Change this scheduled event. Fields not listed stay as they are.'),
      details: [
        first,
        ...(patch.target === undefined
          ? []
          : [
              {
                label: t('calendar.approval.runsIn', 'Runs in'),
                // Another owner's target never reads as "This session", which the Owner row would contradict.
                value: describeTarget(patch.target, owner ? '' : options.sessionId),
              },
            ]),
        { label: t('calendar.approval.event', 'Event'), value: fit(event.title, 'the title') },
        ...(owner ? [{ label: t('calendar.approval.owner', 'Owner'), value: whose(owner) }] : []),
        ...(typeof patch.title === 'string'
          ? [
              {
                label: t('calendar.approval.title', 'Title'),
                value: fit(
                  t('calendar.approval.previous', '{value}, was {previous}', {
                    value: patch.title,
                    previous: event.title,
                  }),
                  'the title change',
                ),
              },
            ]
          : []),
        ...details,
        ...(clears.length ? [{ label: t('calendar.approval.clears', 'Clears'), value: fields(clears) }] : []),
        ...(left.length ? [{ label: t('calendar.approval.leftAsIs', 'Left as is'), value: fields(left) }] : []),
      ],
      ...(content === undefined ? {} : { content }),
    };
  };

  // Another owned host: args are [hostId, id, patch] or [hostId, id, action]. The event is read through the pair now.
  const remote = async (hostId: unknown, id: unknown): Promise<CalendarEvent> => {
    const event =
      typeof hostId === 'string' && typeof id === 'string' ? await options.reachRemote?.(hostId, id) : undefined;
    if (!event) throw new Error('that event is not one this session can change on that host');
    if (event.source) throw new Error('plugin-managed events cannot be changed');
    return event;
  };
  const hostPolicy = (
    normalize: (args: unknown[]) => unknown[],
    describe: (args: unknown[], event: CalendarEvent, review: CalendarReview) => PoApprovalDescription,
  ): PoApprovalPolicy => ({
    requirement: 'human',
    async resolve(args) {
      rejectReserved(args);
      const normalized = normalize([...args]);
      const event = await remote(normalized[0], normalized[1]);
      return mark(normalized, false, {
        revision: event.revision,
        eventId: event.id,
        owner: event.owner,
        hostId: normalized[0] as string,
      });
    },
    describe: async (_input, context) => {
      await refreshNames();
      const { args, review } = takeReview(context?.arguments ?? [], false);
      const event = await remote(args[0], args[1]);
      if (event.revision !== review.revision || review.hostId !== args[0])
        throw new Error('the event changed while this request was being prepared');
      return { source: t('calendar.ui.calendar', 'Calendar'), ...describe(args, event, review) };
    },
  });
  const hostRows = (hostId: unknown, event: CalendarEvent): Detail[] => [
    { label: t('calendar.approval.host', 'Host'), value: fit(String(hostId), 'the host') },
    { label: t('calendar.approval.event', 'Event'), value: fit(event.title, 'the title') },
    { label: t('calendar.approval.owner', 'Owner'), value: whose(event.owner) },
    { label: t('calendar.approval.schedule', 'Schedule'), value: describeSchedule(event.schedule).full },
    { label: t('calendar.approval.runsIn', 'Runs in'), value: describeTarget(event.target, '') },
  ];
  const hostUpdate = hostPolicy(
    (args) => {
      if (args.length !== 3 || typeof args[0] !== 'string' || typeof args[1] !== 'string' || !isObj(args[2]))
        throw new Error('give a host id, an event id and a patch');
      return [args[0], args[1], normalizeUpdate([args[1], args[2]], true)[1]];
    },
    (args, event) => {
      const patch = args[2] as Obj;
      const changed = Object.keys(patch);
      if (!changed.length) throw new Error('the patch changes nothing');
      const { details, content } = starts(patch);
      return {
        title: fit(
          t('calendar.approval.changeHostTitle', 'Change on {host}: {title}', {
            host: String(args[0]),
            title: event.title,
          }),
          'the title',
          TITLE,
        ),
        summary: t(
          'calendar.approval.hostUpdateSummary',
          'Change this scheduled event on another of your hosts. Fields not listed stay as they are.',
        ),
        details: [
          {
            label: t('calendar.approval.change', 'Change'),
            value: fit(t('calendar.approval.updates', 'Updates {fields}', { fields: fields(changed) }), 'the change'),
          },
          ...hostRows(args[0], event),
          ...details,
        ],
        ...(content === undefined ? {} : { content }),
      };
    },
  );
  const hostAction = hostPolicy(
    (args) => {
      if (
        args.length !== 3 ||
        typeof args[0] !== 'string' ||
        typeof args[1] !== 'string' ||
        !['pause', 'resume', 'cancel'].includes(String(args[2]))
      )
        throw new Error('give a host id, an event id and pause, resume or cancel');
      return [...args];
    },
    (args, event) => {
      const text = actions()[args[2] as 'pause' | 'resume' | 'cancel'];
      return {
        title: fit(
          t('calendar.approval.actionHostTitle', '{action} on {host}: {title}', {
            action: text.title,
            host: String(args[0]),
            title: event.title,
          }),
          'the title',
          TITLE,
        ),
        summary: text.summary,
        details: [{ label: t('calendar.approval.change', 'Change'), value: text.change }, ...hostRows(args[0], event)],
      };
    },
  );

  const idOf = (input: unknown): unknown => (isObj(input) ? input.id : input);
  const normalizeAction = (args: unknown[]): unknown[] => {
    if (args.length !== 1 && !(args.length === 2 && isObj(args[1]) && Object.keys(args[1]).length === 0))
      throw new Error('give one event id');
    if (typeof args[0] !== 'string' || !args[0]) throw new Error('give one event id');
    return [args[0]];
  };
  const normalizeToolAction = (args: unknown[]): unknown[] => {
    const [input] = args;
    if (args.length !== 1 || !isObj(input)) throw new Error('give one event id');
    assertKeys(input, ['id']);
    if (typeof input.id !== 'string' || !input.id) throw new Error('give one event id');
    return [{ id: input.id }];
  };
  const describeAction =
    (action: keyof ReturnType<typeof actions>, single: boolean) =>
    async (args: unknown[], review: CalendarReview): Promise<PoApprovalDescription> => {
      const { event } = await findEvent(single ? idOf(args[0]) : args[0], false);
      if (event.revision !== review.revision)
        throw new Error('the event changed while this request was being prepared');
      const text = actions()[action];
      const { details, content } = action === 'resume' || action === 'run-now' ? starts({ ...event }) : { details: [] };
      return {
        title: fit(
          t('calendar.approval.actionTitle', '{action}: {title}', { action: text.title, title: event.title }),
          'the title',
          TITLE,
        ),
        summary:
          action === 'cancel'
            ? `${text.summary} ${event.prompt !== undefined ? t('calendar.approval.promptFinishes', 'A prompt already in progress is left to finish.') : t('calendar.approval.launchStops', 'An in-progress action or workflow launch receives a stop request.')}`
            : text.summary,
        details: [
          { label: t('calendar.approval.change', 'Change'), value: text.change },
          { label: t('calendar.approval.event', 'Event'), value: fit(event.title, 'the title') },
          ...(review.owner ? [{ label: t('calendar.approval.owner', 'Owner'), value: whose(review.owner) }] : []),
          { label: t('calendar.approval.schedule', 'Schedule'), value: describeSchedule(event.schedule).full },
          {
            label: t('calendar.approval.runsIn', 'Runs in'),
            value: describeTarget(event.target, review.owner ? '' : options.sessionId),
          },
          ...details,
        ],
        ...(content === undefined
          ? {}
          : {
              content: fit(content, 'the prompt', PO_APPROVAL_TEXT_LIMITS.content),
            }),
      };
    };

  /** The gate marks a subagent or background call `delegated`; it never skips a person's approval. */
  type SelfContext = { arguments: readonly unknown[]; delegated?: boolean };
  /**
   * Q2 (approved): Po's own non-destructive changes to its own events run unasked. Anything that can widen power
   * or reach still asks: delegated (subagent or background) calls, an agent setup, a plugin action, a central job,
   * a plugin-managed event, another owner's event, another host, or a target outside this session and workspace.
   * Unreadable input asks. Delete and run now are not covered. The same check runs again, fresh, at execution.
   */
  const WIDENING_KEYS = ['assignment', 'action', 'centralJob'];
  const widens = (value: Obj): boolean => WIDENING_KEYS.some((key) => value[key] != null);
  const ownTarget = (target: unknown): boolean => {
    if (target === undefined) return true;
    if (!isObj(target) || target.hostId !== undefined) return false;
    if (target.kind === 'existingSession')
      return target.sessionId === undefined || target.sessionId === options.sessionId;
    return (
      target.kind === 'newSession' && (target.workspaceId === undefined || target.workspaceId === options.workspaceId)
    );
  };
  /** This session's own event, read now: its revision fences the write. Undefined means it asks. */
  const selfOperation: CalendarApproval['selfOperation'] = async (id, patch) => {
    try {
      if (typeof id !== 'string') return undefined;
      const found = await options.reach(id);
      if (!found || found.cross || found.event.source) return undefined;
      // Reachable is not owned: workspace and host events stay with whoever made them.
      const { owner } = found.event;
      if (
        owner.level !== 'session' ||
        owner.sessionId !== options.sessionId ||
        owner.workspaceId !== options.workspaceId
      )
        return undefined;
      if (patch === undefined) return { revision: found.event.revision };
      if (!isObj(patch) || !Object.keys(patch).length || widens(patch) || !ownTarget(patch.target)) return undefined;
      const [, normalized] = normalizeUpdate([id, patch], false) as [string, Obj];
      return { revision: found.event.revision, patch: normalized };
    } catch {
      return undefined;
    }
  };
  /** A new event this session owns, normalized exactly as stored. Undefined means it asks. */
  const selfCreate: CalendarApproval['selfCreate'] = async (draft) => {
    try {
      if (!isObj(draft) || widens(draft)) return undefined;
      const [normalized] = normalizeCreate([draft]) as [Obj];
      return ownTarget(normalized.target) ? normalized : undefined;
    } catch {
      return undefined;
    }
  };
  const createApplies: PoApprovalPolicy['applies'] = async (_input: unknown, context?: SelfContext) => {
    const args = context?.arguments;
    if (!args || context?.delegated) return true;
    try {
      rejectReserved(args);
      return args.length !== 1 || (await selfCreate(args[0])) === undefined;
    } catch {
      return true;
    }
  };
  // Reserved review markers and anything the fresh check cannot prove keep the approval.
  const updateApplies =
    (single: boolean) =>
    async (_input: unknown, context?: SelfContext): Promise<boolean> => {
      const args = context?.arguments;
      if (!args || context?.delegated) return true;
      try {
        rejectReserved(args);
        const [id, patch] = single
          ? isObj(args[0]) && args.length === 1
            ? [args[0].id, args[0].patch]
            : []
          : args.length === 2
            ? args
            : [];
        return patch === undefined || (await selfOperation(id as string, patch)) === undefined;
      } catch {
        return true;
      }
    };
  /** A loop runs a prompt in this session, so only a delegated start asks. */
  const loopApplies: PoApprovalPolicy['applies'] = async (_input: unknown, context?: SelfContext) =>
    !context?.arguments || context.delegated === true;

  /**
   * resolve saves the explicit, marked list; describe reads that same list, so the card shows what replay runs.
   * A reviewed event saves its id, owner and revision. Replay routes to that saved owner and refuses any other.
   */
  const policy = (
    single: boolean,
    normalize: (args: unknown[], cross: boolean) => unknown[],
    describe: (args: unknown[], review: CalendarReview) => PoApprovalDescription | Promise<PoApprovalDescription>,
    reviewed?: { updating: boolean; refuse?: string; always: boolean; validate?: (event: CalendarEvent) => void },
    selfApplies?: PoApprovalPolicy['applies'],
  ): PoApprovalPolicy => ({
    requirement: 'human',
    ...(selfApplies ? { applies: selfApplies } : {}),
    // Another owner's event always asks. Own and Ask Po events keep their existing behaviour: an update asks, the rest run.
    ...(reviewed && !reviewed.always
      ? {
          applies: async (input: unknown) => (await options.reach(String(idOf(input))))?.cross !== false,
        }
      : {}),
    async resolve(args) {
      rejectReserved(args);
      if (!reviewed) return mark(normalize([...args], false), single, {});
      const { event, cross } = await findEvent(idOf(args[0]), reviewed.updating);
      const normalized = normalize([...args], cross);
      if (cross && reviewed.refuse) throw new Error(reviewed.refuse);
      reviewed.validate?.(event);
      return mark(normalized, single, {
        revision: event.revision,
        ...(cross ? { eventId: event.id, owner: event.owner } : {}),
      });
    },
    describe: async (_input, context) => {
      await refreshNames();
      const { args, review } = takeReview(context?.arguments ?? [], single);
      return { source: t('calendar.ui.calendar', 'Calendar'), ...(await describe(args, review)) };
    },
  });
  const RUN_NOW_REFUSED =
    'run now cannot be reviewed against the event revision yet, so it is not available on another owner’s event';
  const action = (name: keyof ReturnType<typeof actions>, single: boolean) =>
    policy(single, single ? normalizeToolAction : normalizeAction, describeAction(name, single), {
      updating: false,
      always: false,
      ...(name === 'run-now' ? { refuse: RUN_NOW_REFUSED } : {}),
    });
  const updateOf = (single: boolean) =>
    policy(
      single,
      single ? normalizeToolUpdate : normalizeUpdate,
      (args, review) =>
        describeUpdate(single ? [(args[0] as Obj).id, (args[0] as Obj).patch] : args, review.revision, review.owner),
      { updating: true, always: true },
      updateApplies(single),
    );

  return {
    create: policy(false, normalizeCreate, describeCreate, undefined, createApplies),
    update: updateOf(false),
    cancel: action('cancel', false),
    delete: policy(
      false,
      (args) => {
        if (args.length !== 1 || typeof args[0] !== 'string' || !args[0] || args[0].length > 256)
          throw new Error('give one Calendar event id');
        return args;
      },
      async (args, review) => {
        const { event } = await findEvent(args[0], false);
        if (event.revision !== review.revision)
          throw new Error('the event changed while this request was being prepared');
        return {
          title: fit(t('calendar.approval.deleteTitle', 'Delete: {title}', { title: event.title }), 'the title', TITLE),
          summary: t(
            'calendar.approval.deleteSummary',
            'Permanently delete this cancelled event and all of its Calendar run history. This cannot be undone.',
          ),
          details: [
            { label: t('calendar.approval.event', 'Event'), value: fit(event.title, 'the title') },
            { label: t('calendar.approval.eventId', 'Event ID'), value: fit(event.id, 'the event id') },
            { label: t('calendar.approval.owner', 'Owner'), value: whose(event.owner) },
          ],
        };
      },
      {
        updating: false,
        always: true,
        validate(event) {
          if (event.source) throw new Error('plugin-managed events cannot be deleted');
          if (event.status !== 'cancelled') throw new Error('only cancelled Calendar events can be deleted');
        },
      },
    ),
    pause: action('pause', false),
    resume: action('resume', false),
    runNow: action('run-now', false),
    loopStart: policy(false, normalizeLoop, describeLoop, undefined, loopApplies),
    hostUpdate,
    hostAction,
    selfOperation,
    selfCreate,
    tool: {
      schedule: policy(true, normalizeCreate, describeCreate, undefined, createApplies),
      update: updateOf(true),
      cancel: action('cancel', true),
    },
  };
}
