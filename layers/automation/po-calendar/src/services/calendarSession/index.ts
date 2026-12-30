import { PO_CONFIG_CONTRACT, type IPoConfigService } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { poHubCreatorPersonKey } from '@agimon-ai/po-core/hubChannel';
import { PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { PO_PERSON_TIME_ZONE_CONTRACT } from '@agimon-ai/po-core/personTimeZone';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_AUDIT_TRAIL_CONTRACT,
  defineServiceContract,
  defineTool,
  type AuditTrailService,
  type PoPluginToolResult,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_LAUNCH_CONTRACT } from '@agimon-ai/po-core/workflow';
import {
  createDeadline,
  PROFILE_RESOLUTION_TIMEOUT_MS,
  PROFILE_RUNTIME_SERVICE,
  type ProfileRuntime,
} from '@agimon-ai/po-profile';
import { PO_WAKE_RECORDS_SERVICE, type PoWakeRecordsService } from '@agimon-ai/po-wake/wakeRecords';
import { type Context, Effect } from 'effect';
import { Check } from 'typebox/value';

import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import { canonicalCalendarJson } from '../../schemas/calendar';
import {
  CalendarAgentDraftSchema,
  CalendarListInputSchema,
  CalendarCancelInputSchema,
  CalendarUpdateInputSchema,
} from '../../schemas/calendarApi';
import type { LoopInstanceSnapshot } from '../../schemas/loopLaunchers';
import {
  LoopStartSchema,
  LoopStopSchema,
  parseCronLoop,
  parseIntervalLoop,
  CronLoopSchema,
  IntervalLoopSchema,
} from '../../schemas/loopTools';
import type { CalendarAction, CalendarEvent, CalendarOwner } from '../../types/calendar';
import { registerCalendarAdmin } from '../calendarAdmin';
import { createCalendarApproval, isReviewed, takeReview } from '../calendarApproval';
import type { CalendarApprovalOptions, CalendarReview } from '../calendarApproval/type';
import { createCalendarAuditResourceProvider } from '../calendarAudit';
import { createCalendarEventsService } from '../calendarEvents';
import { createCalendarSessionExecutor } from '../calendarExecutor';
import { createCalendarNamespace } from '../calendarNamespace';
import type { CalendarOperations } from '../calendarNamespace/type';
import type { CalendarRoot } from '../calendarRoot/type';
import { resolveScheduleInput } from '../calendarSchedule';
import { calendarVisible, sameCalendarOwner } from '../calendarScope';
import type { CalendarScope } from '../calendarScope/type';
import { calendarSetup } from '../calendarSetup';
import { createCalendarWakeProvider } from '../calendarWake';
import { createCalendarIntelligenceContributor } from '../intelligenceContribution';
import { createPoLoopLaunchersService } from '../loopLaunchers';
import type { CalendarSessionState } from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const SOURCE = '@agimon-ai/po-calendar';
// ponytail: po-profile publishes only the service name; move this key to po-profile when it adds one.
const PROFILE_RUNTIME = defineServiceContract<ProfileRuntime>()(PROFILE_RUNTIME_SERVICE, {
  scope: 'session',
  description: "The session's applied profile selection and its provider readiness.",
});
// ponytail: po-wake source exports PO_WAKE_RECORDS_CONTRACT but its dist is not rebuilt yet; switch to it once it is.
const PO_WAKE_RECORDS_CONTRACT = defineServiceContract<PoWakeRecordsService>()(PO_WAKE_RECORDS_SERVICE, {
  scope: 'session',
  description:
    "Supply this trusted assistant session's standing work so the wake reminder fires only when nothing covers it.",
});
const INTERVAL_LAUNCHER = 'po.default';
const CRON_LAUNCHER = 'po.cron';
const SESSION_DETACHED = 'Calendar session detached.';
const result = (details: unknown): PoPluginToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
  details,
});
const snapshot = (event: CalendarEvent): LoopInstanceSnapshot => ({
  instanceId: event.id,
  launcherId: event.schedule.kind === 'cron' ? CRON_LAUNCHER : INTERVAL_LAUNCHER,
  launcherLabel: 'Calendar event',
  label: event.title,
  detail: event.prompt ?? event.workflow?.key ?? event.action?.launcherId,
  state: event.status === 'active' ? 'running' : 'stopping',
  startedAt: new Date(event.createdAt).toISOString(),
});

export function createCalendarSessionState(
  agent: PoHeadlessHostService | undefined,
  root: CalendarRoot,
  owner: { workspaceId: string; sessionId: string },
  starter?: PoSessionStarter,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
): CalendarSessionState {
  const launchers = createPoLoopLaunchersService({
    generation: crypto.randomUUID(),
    createInstanceId: () => crypto.randomUUID(),
    timestamp: () => new Date().toISOString(),
  });
  const validateAction = (action: CalendarAction) => launchers.validateAction(action.launcherId, action.input);
  let profileRuntime: ProfileRuntime | undefined;
  let configService: IPoConfigService | undefined;
  let auditTrail: AuditTrailService | undefined;
  const lifetime = new AbortController();
  const ready = async () => {
    if (!profileRuntime) throw new Error('Calendar profile provider readiness is unavailable.');
    const profile = profileRuntime.readSelection();
    const deadline = createDeadline(
      AbortSignal.any([lifetime.signal, profile.signal]),
      PROFILE_RESOLUTION_TIMEOUT_MS,
      invocation,
    );
    try {
      const result = await deadline.within(() => profileRuntime!.ready());
      if (result.status !== 'done') throw new Error(`Calendar profile provider readiness ${result.status}.`);
      if (profile.signal.aborted || profile.generation !== profileRuntime!.readSelection().generation)
        throw new Error('The applied Calendar profile changed.');
    } finally {
      deadline.dispose();
    }
  };
  // Server-authored from the live applied profile. A profile that is not known yet is left out, never guessed.
  const creator = async () => {
    const profile = profileRuntime?.readSelection().profileName;
    const personKey = starter && profile ? await poHubCreatorPersonKey(owner.sessionId, starter) : undefined;
    return {
      ...owner,
      ...(profile ? { profile } : {}),
      ...(personKey ? { personKey } : {}),
    };
  };
  const value = root.forOwner(
    { level: 'session', ...owner },
    {
      validateAction,
      creator,
      auditTrail: async (mutation) => {
        if (!auditTrail) return;
        await auditTrail.recordCommitted(mutation);
      },
      invocation,
      selection: () => ({
        profile: profileRuntime?.readSelection().profileName,
        domains: agent?.context.selection.state?.['domain']?.slice(),
        preset: agent?.context.selection.state?.['preset']?.[0],
        modes: agent?.context.selection.state?.['mode']?.slice(),
      }),
      ready,
      signal: lifetime.signal,
      setup: async () => {
        await ready();
        const runtime = agent?.context.readRuntimeSetup?.();
        if (!runtime || !profileRuntime || !configService)
          throw new Error('The applied Calendar setup is unavailable.');
        const profile = profileRuntime.readSelection();
        const config = configService.getSnapshot();
        const { modes, profileMemory, subagents } = config.settings;
        const identity = await calendarSetup({
          runtime,
          profile,
          settings: { modes, profileMemory, subagents },
        });
        if (
          lifetime.signal.aborted ||
          profile.generation !== profileRuntime.readSelection().generation ||
          canonicalCalendarJson(runtime) !== canonicalCalendarJson(agent!.context.readRuntimeSetup!()) ||
          config !== configService?.getSnapshot()
        )
          throw new Error('The applied Calendar setup changed.');
        return identity;
      },
    },
  );
  const readOwnedScheduleForSession = () =>
    value.ownedSchedule?.() ??
    Promise.resolve({ status: 'unavailable' as const, reason: 'Calendar schedule is unavailable.' });
  // po-wake owns timing; Calendar only supplies this session's standing events.
  const wakeProvider = createCalendarWakeProvider({
    owner,
    ownedSchedule: readOwnedScheduleForSession,
  });
  const intelligenceContributor = createCalendarIntelligenceContributor({
    owner,
    ownedSchedule: readOwnedScheduleForSession,
    assertAvailable: () => assertAvailable(),
  });
  const events = createCalendarEventsService({
    root,
    owner,
    validateAction,
    creator,
  });
  const scope = value.scope;
  // The session's scope while attached; optional services are read through it at use time.
  let serviceScope: Pick<PoServerScopeService, 'resolve' | 'follow'> | undefined;
  const executor = createCalendarSessionExecutor({
    sessionId: owner.sessionId,
    store: root.store,
    launchers,
    workflows: () => serviceScope?.resolve(PO_WORKFLOW_LAUNCH_CONTRACT),
    modes: () => agent?.context.selection.state?.['mode'] ?? [],
    selection: () => agent?.context.readRuntimeSetup?.().selection,
  });
  let disposed = false;
  const assertAvailable = () => {
    if (disposed) throw new Error('Calendar session is closed.');
  };
  const listOwnedOpen = async () => {
    return (await scope.listOwned()).filter((event) => event.status === 'active' || event.status === 'paused');
  };
  const stop = async (id: string, reason?: string) => {
    const event = (await listOwnedOpen()).find((entry) => entry.id === id);
    if (event) {
      await scope.action(id, 'cancel');
      return true;
    }
    return launchers.stop(id, reason ?? 'Stopped by the person.');
  };
  // A session opened through Ask Po may change that one event at its own owner level.
  const scopeFor = async (id: string) => (await root.changeScope(owner.sessionId, id)) ?? scope;
  // Agents may omit a schedule's zone or give local wall time; both are read in the person's zone.
  const withSchedule = (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !('schedule' in value)) return value;
    const personTimeZone = serviceScope?.resolve(PO_PERSON_TIME_ZONE_CONTRACT)?.read()?.timeZone;
    return {
      ...value,
      schedule: resolveScheduleInput(value.schedule, personTimeZone),
    };
  };
  const refused = (reason: string) => new Error(`${reason} Nothing ran.`);
  /**
   * The scope that may carry out a reviewed change to another owner's event. Everything is read again now: the
   * role (live host state), the event through the catalogue's visibility rule, its owner and its revision. The
   * result is the saved event owner's scope, never one built from input. The write re-checks the revision itself.
   */
  const coordinate = async (id: string, review: CalendarReview): Promise<CalendarScope> => {
    if (!review.owner || review.eventId !== id || typeof review.revision !== 'number')
      throw refused('Its review details are missing.');
    const reached = await root.coordinated?.(owner, id);
    if (!reached) throw refused('This session no longer coordinates that event.');
    if (!sameCalendarOwner(reached.event.owner, review.owner)) throw refused('The event now belongs to someone else.');
    if (reached.event.revision !== review.revision) throw refused('The event changed after it was reviewed.');
    return reached.scope;
  };
  // Only the verified live Home coordinator addresses hosts; its role is read from host state on every call.
  const homeCoordinator = () => {
    const coordinator = root.coordinationOwner?.(owner);
    const hostId = root.hostId?.();
    if (coordinator?.level !== 'global' || !hostId) throw refused('Only the Home coordinator can address hosts.');
    return { coordinator, hostId };
  };
  /** Another owned host, through the Calendar pair only. A refusal stays a refusal: nothing falls back to this host. */
  const pair = (coordinator: { principal?: { issuer: string; subject: string } }) => {
    if (!root.hostPair || !coordinator.principal)
      throw refused(
        'No authorized same-owner transport reaches another host: the Calendar host pair is not enabled here.',
      );
    return { pair: root.hostPair, principal: coordinator.principal };
  };
  const remote = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw refused(error instanceof Error ? error.message : 'That host could not be reached.');
    }
  };
  const remoteList = (coordinator: CalendarOwner, hostId: string, input: unknown) => {
    const { pair: hostPair, principal } = pair(coordinator as { principal?: { issuer: string; subject: string } });
    return remote(() => hostPair.list(principal, hostId, input));
  };
  // A reviewed change to another host's event: the live role, the pair and the reviewed revision are checked now.
  const remoteReviewed = (hostId: string, id: string, review: CalendarReview) => {
    if (review.hostId !== hostId || review.eventId !== id || typeof review.revision !== 'number')
      throw refused('Its review details are missing.');
    const home = homeCoordinator();
    return {
      ...pair(home.coordinator as { principal?: { issuer: string; subject: string } }),
      revision: review.revision,
    };
  };
  const operations: CalendarOperations = {
    create: (input) => scope.create(withSchedule(input)),
    list: (input) => {
      const coordinator = root.coordinationOwner?.(owner);
      if (input && typeof input === 'object' && !Array.isArray(input) && 'hostId' in input) {
        const { hostId, ...rest } = input as Record<string, unknown>;
        const home = homeCoordinator();
        if (hostId !== home.hostId) return remoteList(home.coordinator, hostId as string, rest);
        return root.forOwner(home.coordinator).scope.page(rest);
      }
      return coordinator ? root.forOwner(coordinator).scope.page(input) : scope.page(input, true);
    },
    hosts: async () => {
      const home = homeCoordinator();
      const principal = home.coordinator.level === 'global' ? home.coordinator.principal : undefined;
      const paired = root.hostPair && principal ? await remote(() => root.hostPair!.hosts(principal)) : [];
      if (paired.length)
        return {
          complete: false,
          hosts: [
            { hostId: home.hostId, local: true },
            ...paired.map((host) => ({ hostId: host.hostId, local: false })),
          ],
          remote: {
            available: true,
            missing: 'Owned hosts without a current Calendar pair consent from this host are not listed.',
          },
        };
      return {
        complete: false,
        hosts: [{ hostId: home.hostId, local: true }],
        remote: {
          available: false,
          missing:
            'A server-side same-owner linked-host roster and Calendar request on PoFederationClient, plus a host-wide Home scope on the receiving host.',
        },
      };
    },
    hostUpdate: async (hostId, id, patch, review) => {
      const { pair: hostPair, principal, revision } = remoteReviewed(hostId, id, review);
      return remote(() => hostPair.update(principal, hostId, id, patch, revision));
    },
    hostAction: async (hostId, id, action, review) => {
      const { pair: hostPair, principal, revision } = remoteReviewed(hostId, id, review);
      return remote(() => hostPair.action(principal, hostId, id, action, revision));
    },
    update: async (id, patch, expectedRevision, review) =>
      (review?.owner ? await coordinate(id, review) : await scopeFor(id)).update(
        id,
        withSchedule(patch),
        review?.owner ? review.revision : expectedRevision,
      ),
    get: async (id) => (await (await scopeFor(id)).listOwned()).find((event) => event.id === id),
    action: async (id, action, review) => {
      if (!review?.owner) return (await scopeFor(id)).action(id, action, review?.revision);
      // The scheduler cannot refuse a stale revision, so another owner's event is never run from here.
      if (action === 'run-now') throw refused('Run now is not available on another owner’s event.');
      return (await coordinate(id, review)).action(id, action, review.revision);
    },
    history: async (id, cursor) => (await scopeFor(id)).history(id, cursor),
    async loopStart(input, signal) {
      if (!Check(LoopStartSchema, input)) throw new Error('Provide launcherId and input.');
      if (input.launcherId !== INTERVAL_LAUNCHER && input.launcherId !== CRON_LAUNCHER)
        return await launchers.launch(input.launcherId, {
          ...input,
          interactive: false,
          signal,
        });
      if (input.instanceId)
        throw new Error(
          'Durable recurring event IDs are assigned by Calendar. Omit instanceId for built-in launchers.',
        );
      const prepared = input.launcherId === CRON_LAUNCHER ? parseCronLoop(input.input) : parseIntervalLoop(input.input);
      if (scope.owner.level !== 'session') throw new Error('Loop tools require a session owner.');
      const event = await scope.create(
        withSchedule({
          // safety-cap: bound default event title derived from prompt
          title: prepared.prompt.slice(0, 80),
          prompt: prepared.prompt,
          schedule:
            'cron' in prepared
              ? {
                  kind: 'cron',
                  expr: prepared.cron,
                  ...(prepared.timezone ? { tz: prepared.timezone } : {}),
                }
              : { kind: 'interval', seconds: prepared.intervalSeconds },
          target: { kind: 'existingSession', sessionId: scope.owner.sessionId },
        }),
      );
      return snapshot(event);
    },
    async loopList() {
      return {
        launchers: [
          {
            id: INTERVAL_LAUNCHER,
            source: SOURCE,
            label: 'Interval event',
            inputSchema: { ...IntervalLoopSchema },
            supportsActions: false,
          },
          {
            id: CRON_LAUNCHER,
            source: SOURCE,
            label: 'Cron event',
            inputSchema: { ...CronLoopSchema },
            supportsActions: false,
          },
          ...launchers.listLaunchers(),
        ],
        instances: [
          ...(await listOwnedOpen()).filter((event) => event.schedule.kind !== 'once').map(snapshot),
          ...launchers.listInstances(),
        ],
      };
    },
    async loopStop(input) {
      if (!Check(LoopStopSchema, input)) throw new Error('Provide instanceId.');
      return { stopped: await stop(input.instanceId, input.reason) };
    },
  };
  const personLocale = () => serviceScope?.resolve(PO_PERSON_LOCALE_CONTRACT)?.read();
  let translate: NonNullable<CalendarApprovalOptions['translate']> = (_key, fallback, vars) =>
    formatMessage(fallback, vars);
  const t: typeof translate = (key, fallback, vars) => translate(key, fallback, vars);
  const approval = createCalendarApproval({
    personLocale,
    translate: t,
    ...owner,
    personTimeZone: () => serviceScope?.resolve(PO_PERSON_TIME_ZONE_CONTRACT)?.read()?.timeZone,
    reach: async (id) => {
      const own = await operations.get(id);
      if (own) return { event: own, cross: false };
      const reached = await root.coordinated?.(owner, id);
      return reached && { event: reached.event, cross: true };
    },
    reachRemote: async (hostId, id) => {
      const { pair: hostPair, principal } = pair(
        homeCoordinator().coordinator as {
          principal?: { issuer: string; subject: string };
        },
      );
      return remote(() => hostPair.get(principal, hostId, id));
    },
    names: async () => {
      const targets = await scope.targets();
      return {
        sessions: Object.fromEntries(targets.sessions.map((entry) => [entry.sessionId, entry.name])),
        workspaces: Object.fromEntries(targets.workspaces.map((entry) => [entry.id, entry.name])),
      };
    },
  });
  const tools = [
    defineTool({
      name: 'calendar_schedule',
      effect: 'write',
      approval: approval.tool.schedule,
      label: 'Schedule event',
      description:
        "Schedule a durable one-off, interval or cron prompt owned by this session. Times are in the person's timezone unless schedule.tz names another; a one-off may give at as local time like 2026-05-01T09:00. Missed runs are skipped. New-session runs sleep after settling; existing sleeping sessions wake. Session targets cannot drive other existing sessions.",
      parameters: CalendarAgentDraftSchema,
      executionMode: 'serial',
      async execute(input, { signal }) {
        assertAvailable();
        signal?.throwIfAborted();
        // An approved replay carries its review. Otherwise only this session's own non-widening create (Q2) may run; anything else fails closed.
        const self = isReviewed([input], true) ? undefined : await approval.selfCreate(input);
        return result(await operations.create(self ?? takeReview([input], true).args[0]));
      },
    }),
    defineTool({
      name: 'calendar_list',
      effect: 'read',
      label: 'List events',
      description:
        'Page through scheduled events and peer busy times within your Calendar access. Pass back the cursor to continue.',
      parameters: CalendarListInputSchema,
      async execute(input, { signal }) {
        assertAvailable();
        signal?.throwIfAborted();
        return result(await operations.list(input));
      },
    }),
    defineTool({
      name: 'calendar_cancel',
      effect: 'write',
      approval: approval.tool.cancel,
      label: 'Cancel event',
      description:
        "Cancel a durable event owned by this session. A coordinator may cancel another session's event within its reach after the person approves; its history is kept.",
      parameters: CalendarCancelInputSchema,
      executionMode: 'serial',
      async execute(input, { signal }) {
        assertAvailable();
        signal?.throwIfAborted();
        const reviewed = isReviewed([input], true);
        const { args, review } = reviewed ? takeReview([input], true) : { args: [input], review: undefined };
        if (!Check(CalendarCancelInputSchema, args[0])) throw new Error('Provide the event id.');
        const id = args[0].id;
        if (!invocation) return result(await operations.action(id, 'cancel', review));
        const cancel = async (): Promise<PoPluginToolResult> => {
          try {
            return result(await operations.action(id, 'cancel', review));
          } catch (error) {
            // Only the established not-found disclosure crosses the tool boundary.
            if (error instanceof CalendarRequestError && error.status === 404)
              return { isError: true, content: [{ type: 'text', text: 'Calendar event was not found.' }] };
            throw error;
          }
        };
        let pending: Promise<PoPluginToolResult> | undefined;
        await invocation.runExit(
          Effect.tryPromise({ try: () => (pending = cancel()), catch: () => 'failed' as const }).pipe(
            Effect.match({
              onSuccess: (outcome) => (outcome.isError ? 'not_found' : 'cancelled'),
              onFailure: () => 'failed',
            }),
            Effect.tap((outcome) => Effect.annotateCurrentSpan('calendar.outcome', outcome)),
            Effect.asVoid,
            Effect.withSpan('po_calendar.cancel', undefined, { captureStackTrace: false }),
          ),
          signal ? { signal } : undefined,
        );
        // After dispatch only the original operation can tell whether the write committed.
        if (pending) return pending;
        signal?.throwIfAborted();
        throw new Error(SESSION_DETACHED);
      },
    }),
    defineTool({
      name: 'calendar_update',
      effect: 'write',
      approval: approval.tool.update,
      label: 'Update event',
      description:
        "Change a durable event's title, schedule, target or prompt after the person approves. A coordinator may change another session's event within its reach; the person reviews the event, its owner and the change.",
      parameters: CalendarUpdateInputSchema,
      executionMode: 'serial',
      async execute(input, { signal }) {
        assertAvailable();
        signal?.throwIfAborted();
        // Only a reviewed call reaches here: an approved replay carries its review, a legacy one fails closed.
        if (!isReviewed([input], true)) {
          const { id, patch } = (input ?? {}) as {
            id?: unknown;
            patch?: unknown;
          };
          const self = await approval.selfOperation(String(id), patch);
          if (self?.patch) return result(await operations.update(String(id), self.patch, self.revision));
        }
        const { args, review } = takeReview([input], true);
        const { id, patch } = args[0] as { id: string; patch: unknown };
        if (typeof review.revision !== 'number') throw new Error('Its review details are missing. Nothing ran.');
        return result(await operations.update(id, patch, review.revision, review));
      },
    }),
  ];
  return {
    value,
    tools,
    command: {
      description:
        'List or manage this session’s events: /calendar [pause|resume|cancel|run-now id]. /loops stop id is supported.',
      async execute(args, execution) {
        const parts = args.trim().split(/\s+/u);
        let value: unknown;
        if (!args.trim()) value = await listOwnedOpen();
        else if (parts.length === 2 && parts[0] === 'stop') value = { stopped: await stop(parts[1]!) };
        else if (parts.length === 2 && ['pause', 'resume', 'cancel', 'run-now'].includes(parts[0]!))
          value = await scope.action(parts[1]!, parts[0] as 'pause' | 'resume' | 'cancel' | 'run-now');
        else throw new Error('Usage: /calendar [pause|resume|cancel|run-now id] or /loops stop id');
        await execution.notify({
          body: JSON.stringify(value, null, 2),
          level: 'info',
        });
      },
    },
    launchers,
    events,
    attach(scope) {
      serviceScope = scope;
      translate = (key, fallback, vars) =>
        scope.resolve(PO_LANG_CONTRACT)?.t(personLocale(), key, fallback, vars) ?? formatMessage(fallback, vars);
      const stops = [
        scope.follow(PROFILE_RUNTIME, (bound) => {
          profileRuntime = bound;
          return () => {
            if (profileRuntime === bound) profileRuntime = undefined;
          };
        }),
        scope.follow(PO_CONFIG_CONTRACT, (config) => {
          configService = config;
          return () => {
            if (configService === config) configService = undefined;
          };
        }),
        scope.follow(PO_WAKE_RECORDS_CONTRACT, (records) => records.register(wakeProvider)),
        scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
          const registration = intelligence.register(intelligenceContributor);
          return () => registration.dispose();
        }),
        scope.follow(PO_AUDIT_TRAIL_CONTRACT, (bound) => {
          auditTrail = bound;
          return () => {
            if (auditTrail === bound) auditTrail = undefined;
          };
        }),
        scope.follow(PO_AUDIT_RESOURCE_CONTRACT, (registry) =>
          registry.register(
            createCalendarAuditResourceProvider({
              getEvent: (id) => root.store.get(id),
              canReadEvent: async (event) => calendarVisible(value.scope.owner, event),
            }),
          ),
        ),
        root.executors.register(owner.sessionId, executor),
      ];
      const session = agent?.context.session;
      // Only the recipient's own mounted session can write this message. Older hosts cannot acknowledge a durable append.
      if (root.notices && session?.admitMessage && session.appendMessageOnce)
        stops.push(
          root.notices.attach(owner, {
            async admit(message, delivery, requestId) {
              if (delivery === 'followUp' && !(await session.admitMessage!(message, 'followUp', requestId)))
                throw new Error('Calendar notice admission is not tracked.');
              // Follow-up admission can be queued and lost on interruption. The keyed append confirms
              // placement (or refuses while queued) and fills an interrupted input without another turn.
              await session.appendMessageOnce!(message, requestId);
            },
          }),
        );
      stops.push(
        scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
          if (!agent) return undefined;
          const binding = new AbortController();
          const registration = codemode.register(
            SOURCE,
            createCalendarNamespace({
              ...owner,
              operations,
              approval,
              signal: binding.signal,
              assertAvailable() {
                assertAvailable();
                agent.assertActive(SOURCE);
              },
            }),
          );
          let restriction: { dispose(): void } | undefined;
          let admin: (() => void) | undefined;
          const detach = () => {
            binding.abort();
            try {
              admin?.();
            } finally {
              try {
                restriction?.dispose();
              } finally {
                registration.dispose();
              }
            }
          };
          try {
            restriction = agent.registerToolRestriction({ excludedTools: tools.map((tool) => tool.name) });
            admin = registerCalendarAdmin(
              {
                ...owner,
                agent,
                root,
                creator,
                personLocale,
                translate: t,
                personTimeZone: () => serviceScope?.resolve(PO_PERSON_TIME_ZONE_CONTRACT)?.read()?.timeZone,
              },
              (namespace) => codemode.register(SOURCE, namespace),
            );
            return detach;
          } catch (error) {
            detach();
            throw error;
          }
        }),
      );
      return () => {
        for (const stop of stops.reverse()) stop?.();
        translate = (_key, fallback, vars) => formatMessage(fallback, vars);
        if (serviceScope === scope) serviceScope = undefined;
      };
    },
    async onStart() {
      agent?.context.client.setStatus('po-calendar', 'Calendar ready');
    },
    onDispose: async () => {
      disposed = true;
      lifetime.abort(new Error(SESSION_DETACHED));
      events.dispose();
      agent?.context.client.setStatus('po-calendar', undefined);
      await launchers.dispose(SESSION_DETACHED);
    },
  };
}
