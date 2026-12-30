import { listDomainNamesAsync } from '@agimon-ai/po-config/domains';
import { isLocalPackageSpecifier, readPresetsConfig } from '@agimon-ai/po-config/presets';
import { loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import type { PoFederationClient } from '@agimon-ai/po-core';
import { COORDINATOR_SESSION_PROVENANCE, PO_CHILD_REPORT_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { BACKGROUND_CONTEXT, getOrThrow, readTextIfExists } from '@agimon-ai/po-core/platform';
import {
  defineServiceContract,
  PO_FS_CONTRACT,
  PO_AUDIT_STORE_CONTRACT,
  PO_HUMAN_IDENTITY_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_OUTCOME_CONTRACT, type PoWorkflowOutcomeService } from '@agimon-ai/po-core/workflow';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { PROFILE_SOURCES_SERVICE, resolveInitialProfile, type ProfileSources } from '@agimon-ai/po-profile';
import { Cause, Effect, Exit, type Path, Queue, Schedule } from 'effect';
import { Check } from 'typebox/value';

import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import { CalendarAssignmentSchema, CalendarEventSchema, canonicalCalendarJson } from '../../schemas/calendar';
import type {
  CalendarAssignment,
  CalendarOwner,
  CalendarEventInput,
  CalendarEventDraft,
  CalendarEvent,
  CalendarOccurrence,
} from '../../types/calendar';
import type {
  CalendarVerifiedWorkerContext,
  CalendarWorkerDecision,
  CalendarWorkerReceiveReply,
} from '../../types/calendarApi';
import { createCalendarApi } from '../calendarApi';
import {
  calendarHostAuditRecorder,
  recordCalendarAudit,
  calendarAuditResource,
  calendarAuditMutationKey,
  CALENDAR_AUDIT_PRODUCER,
} from '../calendarAudit';
import type { CalendarCloudReply } from '../calendarCloud/type';
import { createCalendarDispatcher } from '../calendarDispatcher';
import { createCalendarExecutors } from '../calendarExecutor';
import { createCalendarHostPair, PO_CALENDAR_HOST_PAIR_SERVICE, type CalendarHostPairPorts } from '../calendarHostPair';
import { createCalendarLauncher } from '../calendarLauncher';
import { calendarDatabase } from '../calendarModel';
import { createCalendarNotices } from '../calendarNotice';
import { createCalendarOutbox } from '../calendarOutbox';
import { createCalendarOwnerCleanup, readOwnerState } from '../calendarOwnerCleanup';
import type { CalendarOwnerState } from '../calendarOwnerCleanup/type';
import { createCalendarQueueWorker } from '../calendarQueueWorker';
import { createCalendarScheduler } from '../calendarScheduler';
import { calendarVisible, createCalendarScope, sameCalendarOwner } from '../calendarScope';
import { calendarWorkflowLauncher } from '../calendarSetup';
import type { CalendarSetupResult } from '../calendarSetup/type';
import { createCalendarStore } from '../calendarStore';
import { hasOpenCalendarOccurrence, readOwnedSchedule } from '../calendarWake';
import { FEDERATION_CLIENT } from './federation';
import {
  CALENDAR_ROOT_SERVICE,
  type CalendarOwnerOptions,
  type CalendarRoot,
  type CalendarRootHandle,
  type CalendarRootTiming,
  type CalendarRun,
} from './type';

const CALENDAR_PACKAGE = '@agimon-ai/po-calendar';
// po-profile publishes plugin-contributed profiles here; plugins such as po-unsendbox register at the global level.
const PROFILE_SOURCES = defineServiceContract<ProfileSources>()(PROFILE_SOURCES_SERVICE, {
  scope: 'host',
  description: 'Profiles plugins contribute beside the profile files.',
});
// ponytail: po-core publishes only the service names; move these keys to po-core when it adds them.
export { FEDERATION_CLIENT };
const CALENDAR_HOST_PAIR = defineServiceContract<CalendarHostPairPorts>()(PO_CALENDAR_HOST_PAIR_SERVICE, {
  scope: 'host',
  description: 'Owned-host Calendar pairing ports: self, roster, grants and requests.',
});

export interface CalendarRootInput extends CalendarRootTiming {
  readonly host: Pick<PoServerHostService, 'scope' | 'context'>;
  readonly scope: PoServerScopeService;

  readonly path: Path.Path;
  readonly namespace: ScopedPoDbNamespace;
}

export async function createCalendarRoot({
  host: server,
  scope: serverScope,
  namespace,
  path,
  clock,
  alarm,
  noticeAlarm,
  invocation,
}: CalendarRootInput): Promise<CalendarRootHandle> {
  const host = server.context;
  const sessions = host.sessionService;
  if (server.scope !== 'host') {
    // Plugins read their own events across levels from the global root alone.
    const shared = serverScope.resolve(CALENDAR_ROOT_SERVICE);
    if (!shared) throw new Error('Calendar scheduling requires the global Node host.');
    return { value: shared, start: async () => undefined, dispose: async () => undefined };
  }
  if (!sessions?.scopes || !sessions.dormant || !host.homeDirectory)
    throw new Error('Calendar scheduling requires the global Node host and an admitted home directory.');
  const lifetime = new AbortController();
  let federationClient: PoFederationClient | undefined;
  // Optional binding: local scheduling stays available without a federation provider.
  const federationProvider = serverScope.follow(FEDERATION_CLIENT, (bound) => {
    federationClient = bound;
    return () => {
      if (federationClient === bound) federationClient = undefined;
    };
  });
  // Optional and off by default: unbound, the owned-host pair finds no self, roster or grant and refuses.
  let pairPorts: CalendarHostPairPorts | undefined;
  const pairProvider = serverScope.follow(CALENDAR_HOST_PAIR, (bound) => {
    pairPorts = bound;
    return () => {
      if (pairPorts === bound) pairPorts = undefined;
    };
  });
  const unbound = () =>
    new CalendarRequestError({ message: 'Calendar host pair is not enabled on this host.', status: 403 });
  const pairs: CalendarHostPairPorts = {
    now: () => (pairPorts ? pairPorts.now() : Date.now()),
    self: () => pairPorts?.self(),
    roster: async () => pairPorts?.roster(),
    grant: async (pair) => pairPorts?.grant(pair),
    send: async (request) => {
      if (!pairPorts) throw unbound();
      return pairPorts.send(request);
    },
  };
  const client: PoFederationClient = {
    hostId: () => federationClient?.hostId(),
    owner: () => federationClient?.owner?.(),
    calendarAuthorities: async () => federationClient?.calendarAuthorities?.() ?? [],
    calendarCall: async (request, workId) => {
      if (!federationClient?.calendarCall) throw new Error('Central Calendar service is unavailable.');
      return federationClient.calendarCall(request, workId);
    },
    calendarWorker: async (request, workId) => {
      if (!federationClient?.calendarWorker) throw new Error('Central Calendar worker is unavailable.');
      return federationClient.calendarWorker(request, workId);
    },
    saveGrant: async (workId, grant) => {
      if (!federationClient) throw new Error('Cross-host events need a networked host.');
      await federationClient.saveGrant(workId, grant);
    },
    fire: async (workId, request) =>
      federationClient ? federationClient.fire(workId, request) : { ok: false, reason: 'unavailable', retryable: true },
  };
  let outcomes: PoWorkflowOutcomeService | undefined;
  // Optional: without the Workflow layer a launch never reaches this point, and waiting receipts stay pending.
  const outcomesProvider = serverScope.follow(PO_WORKFLOW_OUTCOME_CONTRACT, (bound) => {
    outcomes = bound;
    return () => {
      if (outcomes === bound) outcomes = undefined;
    };
  });
  const releaseFollowers = () => {
    federationProvider();
    pairProvider();
    outcomesProvider();
  };
  try {
    const fs = serverScope.resolve(PO_FS_CONTRACT);
    if (!fs) throw new Error('Calendar platform services are unavailable.');
    const database = calendarDatabase(namespace);
    const onError = (error: unknown) => {
      if (lifetime.signal.aborted) return;
      try {
        host.onNotice(`Calendar: ${error instanceof Error ? error.message : String(error)}`);
      } catch (cause) {
        // Host access can end before the database generation finishes draining.
        if (!(cause instanceof Error && cause.message === 'Host activation ended.')) throw cause;
      }
    };
    const now = () => clock.currentTimeMillisUnsafe();
    // Only mounted operations enter through PoInvocation. Acquisition and background fibers
    // already belong to the root scope and never depend on a mounted runtime.
    const run: CalendarRun = async (program, signal) => {
      const exit = await invocation.runExit(program, { signal });
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        throw Cause.isUnknownError(error) ? error.cause : error;
      }
      return exit.value;
    };
    const store = await createCalendarStore({
      run,
      now,
      database,
      hostId: () => client.hostId(),
      owner: () => client.owner?.(),
      onChanged: () => host.bumpRevision?.('calendar'),
    });
    const executors = createCalendarExecutors();
    const notices = createCalendarNotices({
      run,
      outcomes: () => outcomes,
      arm: noticeAlarm.arm,
      now,
      store,
      sessions,
      // Resolved per delivery: po-session may bind the ledger after Calendar starts.
      childReports: () => serverScope.resolve(PO_CHILD_REPORT_CONTRACT),
      onError,
    });
    const onNotice = () => void notices.process().catch(onError);
    // Sessions Calendar created, released on the 15s timer once idle and holding no work (such as a child's
    // owed report to its parent). An immediate release could end the child before it reports.
    const sleepers = new Set<string>();
    const releaseSleepers = async () => {
      for (const sessionId of sleepers) {
        if (sessions.isLive(sessionId)) await sessions.release!(sessionId, { onlyIfIdle: true });
        if (!sessions.isLive(sessionId)) sleepers.delete(sessionId);
      }
    };
    let dispatcher: ReturnType<typeof createCalendarDispatcher>;
    const cleanup = createCalendarOwnerCleanup({
      store,
      abort: (eventId) => dispatcher?.cancel(eventId),
      onError,
    });
    // This host's directory is authoritative for its own sessions, sleeping ones included. Anything it cannot
    // answer for (another host's owner, an unreadable directory) is unknown, never deleted.
    const ownerState = (owner: CalendarOwner): CalendarOwnerState => readOwnerState(sessions, owner, store.hostId);
    const outbox = createCalendarOutbox({
      run,
      now,
      store,
      client,
      ownerGone: async (event) => {
        const owned = event.homeHostId === store.hostId ? ownerState(event.owner) : 'unknown';
        if (owned === 'missing') await cleanup.cancelMissing(event);
        return owned;
      },
    });
    // `directory` is declared below; validateCwd only runs after the root is built.
    const launcher = createCalendarLauncher({
      sessions,
      hostId: () => store.hostId,
      validateCwd: (target) => directory.validateCwd(target),
    });
    try {
      dispatcher = createCalendarDispatcher({
        run,
        store,
        sessions,
        executors,
        onError,
        outbox,
        launcher,
        hostId: () => store.hostId,
        checkAssistant: (workspaceId, profile, sessionId) => assistantSession(workspaceId, profile) === sessionId,
        onNotice,
        ownerState: (owner) => (owner.level === 'session' ? ownerState(owner) : 'exists'),
        cleanup,
        releaseLater: (sessionId) => sleepers.add(sessionId),
      });
    } catch (error) {
      await store.close();
      throw error;
    }
    const scheduler = createCalendarScheduler({
      now,
      arm: alarm.arm,
      store,
      dispatch: (event, occurrence) => dispatcher.dispatch(event, occurrence),
      drain: () => dispatcher.drain(),
      hasPending: () => dispatcher.hasPending(),
      onError,
      nextRetry: async () => outbox?.nextRetry(),
    });
    const directory = {
      workspaces: () => host.repositories?.() ?? [],
      sessions: () => sessions.scopes!(),
      dormant: () => sessions.dormant!(),
      validateCwd: async (target: { workspaceId: string; cwd: string }) => {
        const workspace = directory.workspaces().find((entry) => entry.id === target.workspaceId && entry.active);
        if (!workspace) throw new CalendarRequestError({ message: 'Choose an available workspace.', status: 400 });
        if (!path.isAbsolute(target.cwd))
          throw new CalendarRequestError({ message: 'Choose an absolute session directory.', status: 403 });
        let root: string;
        let cwd: string;
        try {
          [root, cwd] = await Promise.all([
            directory.canonicalPath(workspace.path),
            directory.canonicalPath(target.cwd),
          ]);
        } catch (cause) {
          const error = new CalendarRequestError({ message: 'The session directory is unavailable.', status: 400 });
          // Keep filesystem details off the serialized request error.
          Object.defineProperty(error, 'cause', { value: cause, configurable: true, writable: true });
          throw error;
        }
        const relative = path.relative(root, cwd);
        const knownCheckout = directory
          .sessions()
          .some((entry) => entry.workspaceId === target.workspaceId && path.resolve(entry.cwd) === cwd);
        if (!knownCheckout && (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)))
          throw new CalendarRequestError({
            message: 'The new session directory is outside this workspace.',
            status: 403,
          });
      },
      canonicalPath: async (target: string) => getOrThrow(await fs.canonicalPath(target, BACKGROUND_CONTEXT)),
    };
    // Cache one configuration snapshot per target workspace in the provided Calendar root.
    // ponytail: domains and presets stay cached for the host's lifetime; profiles are read per write in validateProfile.
    const loadConfiguration = async (repoRoot: string) => {
      const [domains, presetsConfig] = await Promise.all([
        listDomainNamesAsync(fs, repoRoot, BACKGROUND_CONTEXT, host.homeDirectory!, host.environment ?? {}, path),
        readPresetsConfig(fs, repoRoot, BACKGROUND_CONTEXT, {
          homeDirectory: host.homeDirectory!,
          path,
          environment: host.environment ?? {},
        }),
      ]);
      const names = new Map<string, Promise<string | undefined>>();
      const hasCalendar = async (preset: string) => {
        const definitions = [
          presetsConfig.default,
          ...presetsConfig.preset[preset]!.layers.map((name) => presetsConfig.layers[name]),
        ];
        for (const definition of definitions) {
          for (const entry of definition?.packages ?? []) {
            const specifier = typeof entry === 'string' ? entry : entry.name;
            if (!isLocalPackageSpecifier(specifier, path)) {
              if (specifier === CALENDAR_PACKAGE) return true;
              continue;
            }
            const manifestPath = path.resolve(definition!.baseDirectory, specifier, 'package.json');
            if (!names.has(manifestPath))
              names.set(
                manifestPath,
                (async () => {
                  const text = await readTextIfExists(fs, manifestPath, BACKGROUND_CONTEXT);
                  if (!text) return undefined;
                  const manifest: { name?: string } = JSON.parse(text);
                  return manifest.name;
                })(),
              );
            if ((await names.get(manifestPath)) === CALENDAR_PACKAGE) return true;
          }
        }
        return false;
      };
      const calendarPresets = new Set<string>();
      for (const preset of Object.keys(presetsConfig.preset))
        if (await hasCalendar(preset)) calendarPresets.add(preset);
      return {
        domains,
        presets: Object.keys(presetsConfig.preset),
        calendarPresets,
      };
    };
    const configurations = new Map<string, ReturnType<typeof loadConfiguration>>();
    // The same rule session start applies: a file profile, or one a plugin contributes within the readiness deadline.
    const validateProfile = async (profile: string, workspaceId: string, repoRoot: string) => {
      const files = await loadProfilesAsync(
        fs,
        repoRoot,
        BACKGROUND_CONTEXT,
        host.homeDirectory!,
        host.environment ?? {},
        path,
      );
      const outcome = await resolveInitialProfile(files, serverScope.resolve(PROFILE_SOURCES), {
        intent: { kind: 'named', name: profile },
        scope: { workspaceId },
        signal: lifetime.signal,
        invocation,
      });
      if (outcome.resolvedProfile === profile) return;
      const code = outcome.warning?.code;
      const reason =
        code === 'timeout'
          ? ' (its source was not ready in time)'
          : code === 'source-failed'
            ? ' (its source failed)'
            : '';
      throw new Error(`Unknown profile: ${profile}${reason}`);
    };
    // ponytail: change grants live in memory, so a host restart ends them; ask again to get a new session.
    const changes = new Map<string, string>();
    const centralOccurrences = new Map<string, CalendarOccurrence>();
    const sessionReadiness = new Map<string, CalendarOwnerOptions>();
    type LiveSetup = {
      sessionId: string;
      workspaceId: string;
      cwd: string;
      runtime: CalendarOwnerOptions;
      setup: CalendarSetupResult;
    };
    const readLiveSetup = async (sessionId: string): Promise<LiveSetup | undefined> => {
      const runtime = sessionReadiness.get(sessionId);
      const session = directory.sessions().find((entry) => entry.sessionId === sessionId);
      if (
        !runtime?.setup ||
        !runtime.ready ||
        runtime.signal?.aborted ||
        !session?.workspaceId ||
        !directory.workspaces().some((entry) => entry.id === session.workspaceId && entry.active)
      )
        return undefined;
      try {
        await runtime.ready();
        const setup = await runtime.setup();
        const current = directory.sessions().find((entry) => entry.sessionId === sessionId);
        if (
          sessionReadiness.get(sessionId) !== runtime ||
          runtime.signal?.aborted ||
          current?.workspaceId !== session.workspaceId ||
          current.cwd !== session.cwd ||
          !directory.workspaces().some((entry) => entry.id === session.workspaceId && entry.active)
        )
          return undefined;
        return {
          sessionId,
          workspaceId: session.workspaceId,
          cwd: session.cwd,
          runtime,
          setup,
        };
      } catch {
        await invocation.runExit(
          Effect.logWarning('Calendar skipped a session because its provider or applied setup was unavailable.'),
        );
        return undefined;
      }
    };
    const selectSetup = async (selection: {
      sessionId?: string;
      workspaceId?: string;
      assignment?: CalendarAssignment;
      digest?: string;
      portable?: boolean;
    }): Promise<LiveSetup | undefined> => {
      const candidates = [...new Set(directory.sessions().map((entry) => entry.sessionId))]
        .filter((id) => !selection.sessionId || selection.sessionId === id)
        .map(async (sessionId) => {
          const candidate = await readLiveSetup(sessionId);
          if (
            !candidate ||
            (selection.workspaceId && candidate.workspaceId !== selection.workspaceId) ||
            (selection.digest && candidate.setup.digest !== selection.digest) ||
            (selection.portable && !candidate.setup.portable) ||
            Object.entries(selection.assignment ?? {}).some(
              ([axis, wanted]) =>
                wanted !== undefined &&
                canonicalCalendarJson(wanted) !==
                  canonicalCalendarJson(candidate.setup.assignment[axis as keyof CalendarAssignment]),
            )
          )
            throw new Error('This Calendar session setup is ineligible.');
          return candidate;
        });
      // Equal digests are interchangeable. An unready peer must not block a ready receiver.
      if (selection.digest) return Promise.any(candidates).catch(() => undefined);
      const matches = (await Promise.allSettled(candidates)).flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      if (new Set(matches.map((entry) => entry.setup.digest)).size > 1)
        throw new CalendarRequestError({
          message: 'Choose a session or an assignment that identifies one applied Calendar setup.',
          status: 409,
        });
      return matches[0];
    };
    const checkSetup = async (selected: LiveSetup, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const current = await readLiveSetup(selected.sessionId);
      signal?.throwIfAborted();
      if (
        !current ||
        current.runtime !== selected.runtime ||
        current.workspaceId !== selected.workspaceId ||
        current.cwd !== selected.cwd ||
        current.setup.digest !== selected.setup.digest ||
        canonicalCalendarJson(current.setup.assignment) !== canonicalCalendarJson(selected.setup.assignment)
      )
        throw new Error('The applied Calendar worker setup changed.');
      return current;
    };
    const executionStore = {
      get: store.get.bind(store),
      getOccurrence: async (id: string) => centralOccurrences.get(id) ?? store.getOccurrence(id),
    };
    const prepareCentral = async (
      owner: CalendarOwner,
      event: CalendarEventDraft,
      grant?: unknown,
    ): Promise<CalendarEventInput> => {
      if (owner.level === 'global')
        throw new CalendarRequestError({ message: 'Central scheduling needs workspace ownership.', status: 409 });
      const hostId = client.hostId();
      const principal = client.owner?.();
      if (!hostId || !principal)
        throw new CalendarRequestError({ message: 'Central scheduling needs an enrolled host.', status: 409 });
      const identity = canonicalCalendarJson(principal);
      const checkOrigin = () => {
        if (client.hostId() !== hostId || canonicalCalendarJson(client.owner?.()) !== identity)
          throw new CalendarRequestError({ message: 'The Calendar host identity changed.', status: 409 });
      };
      const selected = await selectSetup({
        workspaceId: owner.workspaceId,
        ...(owner.level === 'session'
          ? { sessionId: owner.sessionId }
          : event.target.kind === 'existingSession'
            ? { sessionId: event.target.sessionId }
            : {}),
        assignment: event.assignment,
      });
      if (!selected)
        throw new CalendarRequestError({
          message: 'A matching live Calendar session setup is unavailable.',
          status: 409,
        });
      const portable = event.centralJob?.portable === true;
      if (portable && !selected.setup.portable)
        throw new CalendarRequestError({ message: 'This applied Calendar setup is not portable.', status: 409 });
      await checkSetup(selected);
      checkOrigin();
      if (grant) {
        const envelope = grant as Parameters<PoFederationClient['saveGrant']>[1];
        if (
          envelope.payload?.workspaceId !== owner.workspaceId ||
          envelope.payload?.constraints?.setupDigest !== selected.setup.digest ||
          envelope.payload?.constraints?.securityScope !== canonicalCalendarJson({ principal })
        )
          throw new CalendarRequestError({
            message: 'Calendar consent does not match this applied setup.',
            status: 403,
          });
        await client.saveGrant(`calendar/${owner.workspaceId}/${selected.setup.digest}`, envelope);
      }
      await checkSetup(selected);
      checkOrigin();
      return {
        ...event,
        assignment: event.target.kind === 'newSession' ? selected.setup.assignment : event.assignment,
        centralJob: {
          ...event.centralJob,
          origin: {
            hostId,
            owner: { ...owner, hostId },
            workspaceId: owner.workspaceId,
            principal: { ...principal },
          },
          lane: {
            securityScope: canonicalCalendarJson({ principal }),
            setupDigest: selected.setup.digest,
            ...(!portable ? { targetHostId: hostId } : {}),
          },
        },
      };
    };
    const trustedAssistantSession = ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
      const session = directory.sessions().find((entry) => entry.sessionId === sessionId);
      // po-assistant-terminology: ignore - persisted directory session key
      return session?.workspaceId === workspaceId && session.bot !== undefined;
    };
    const assistantSession = (workspaceId: string, profile: string) => {
      if (!profile || !directory.workspaces().some((entry) => entry.id === workspaceId && entry.active))
        throw new Error('The assistant workspace or profile is unavailable.');
      const matches = directory.sessions().filter((entry) => {
        const runtime = sessionReadiness.get(entry.sessionId);
        // po-assistant-terminology: ignore - persisted directory session key
        return (
          entry.workspaceId === workspaceId &&
          entry.bot !== undefined &&
          !runtime?.signal?.aborted &&
          runtime?.selection?.().profile === profile
        );
      });
      if (matches.length !== 1)
        throw new Error('Expected exactly one live trusted assistant with the creator profile in this workspace.');
      return matches[0]!.sessionId;
    };
    const hostAudit = calendarHostAuditRecorder(
      () => serverScope.resolve(PO_AUDIT_STORE_CONTRACT),
      invocation,
      () => serverScope.resolve(PO_HUMAN_IDENTITY_CONTRACT),
      () => host.onNotice('Calendar audit coverage is degraded.'),
    );
    const forOwner = (owner: CalendarOwner, options: CalendarOwnerOptions = {}): CalendarRoot => {
      if (owner.level === 'session' && options.ready && options.setup && !options.signal?.aborted) {
        sessionReadiness.set(owner.sessionId, options);
        options.signal?.addEventListener(
          'abort',
          () => {
            if (sessionReadiness.get(owner.sessionId) === options) sessionReadiness.delete(owner.sessionId);
          },
          { once: true },
        );
      }
      const central: NonNullable<Parameters<typeof createCalendarScope>[0]['central']> = {
        enabled: () => owner.level !== 'global' && !!client.owner?.(),
        call: async (method, args, caller) => {
          if (owner.level === 'global')
            throw new CalendarRequestError({ message: 'Central scheduling needs workspace ownership.', status: 409 });
          const hostId = client.hostId();
          const principal = canonicalCalendarJson(client.owner?.());
          const securityScope = canonicalCalendarJson({
            principal: client.owner?.(),
          });
          let setupDigest: string | undefined;
          let selected: LiveSetup | undefined;
          if (method === 'create' || method === 'writeSourced') {
            const input = args[method === 'create' ? 0 : 1] as CalendarEventInput;
            // The central authority verifies this host id, which is the enrolled one.
            if (input.createdBy && hostId) input.createdBy = { ...input.createdBy, hostId };
            const current = await prepareCentral(owner, {
              ...input,
              owner,
            });
            if (
              canonicalCalendarJson(current.centralJob) !== canonicalCalendarJson(input.centralJob) ||
              canonicalCalendarJson(current.assignment) !== canonicalCalendarJson(input.assignment)
            )
              throw new CalendarRequestError({ message: 'The applied Calendar source setup changed.', status: 409 });
            setupDigest = current.centralJob!.lane.setupDigest;
          }
          if (
            method === 'update' &&
            args[1] &&
            typeof args[1] === 'object' &&
            'assignment' in args[1] &&
            args[1].assignment !== undefined
          ) {
            const assignment = args[1].assignment;
            if (assignment !== null && !Check(CalendarAssignmentSchema, assignment))
              throw new CalendarRequestError({ message: 'Invalid Calendar assignment.', status: 400 });
            selected = await selectSetup({
              workspaceId: owner.workspaceId,
              ...(owner.level === 'session' ? { sessionId: owner.sessionId } : {}),
              assignment: (assignment ?? undefined) as CalendarAssignment | undefined,
            });
            if (!selected)
              throw new CalendarRequestError({
                message: 'A matching live Calendar setup is unavailable.',
                status: 409,
              });
            args = [args[0], { ...args[1], assignment: selected.setup.assignment }];
            setupDigest = selected.setup.digest;
          }
          const authorities = (await client.calendarAuthorities!()).filter(
            (entry) => entry.workspaceId === owner.workspaceId,
          );
          const matching = authorities.filter(
            (entry) => !setupDigest || (entry.setupDigest === setupDigest && entry.securityScope === securityScope),
          );
          const authority =
            matching.find((entry) => entry.workId === `calendar/${owner.workspaceId}/${setupDigest}`) ?? matching[0];
          if (selected) await checkSetup(selected);
          if (client.hostId() !== hostId || canonicalCalendarJson(client.owner?.()) !== principal)
            throw new CalendarRequestError({ message: 'The Calendar source identity changed.', status: 409 });
          const reply = (await client.calendarCall!(
            {
              workspaceId: owner.workspaceId,
              owner,
              method,
              args,
              actionChecked: !!options.validateAction,
              ...(setupDigest ? { setupDigest } : {}),
            },
            authority?.workId ?? `calendar/${owner.workspaceId}`,
          )) as CalendarCloudReply;
          if (!reply.ok) throw new CalendarRequestError({ message: reply.error, status: reply.status ?? 409 });
          if (reply.audit)
            await recordCalendarAudit(options.auditTrail ?? hostAudit, { ...reply.audit, caller }, invocation);
          return reply.value;
        },
        prepare: (event, grant) => prepareCentral(owner, event, grant),
      };
      const scope = createCalendarScope({
        owner,
        client,
        store,
        scheduler,
        directory,
        validateAction: options.validateAction,
        creator: options.creator,
        auditTrail: options.auditTrail ?? hostAudit,
        invocation,
        central,
        validateAssignment: async (event) => {
          // Central creation is checked against the live applied source setup above.
          if (owner.level !== 'global' && client.owner?.()) return;
          if (!event.assignment || event.target.kind !== 'newSession') return;
          const workspaceId = event.target.workspaceId;
          const workspace = directory.workspaces().find((entry) => entry.id === workspaceId);
          if (!workspace) throw new Error('Choose an available workspace.');
          if (!configurations.has(workspace.id)) configurations.set(workspace.id, loadConfiguration(workspace.path));
          const catalog = await configurations.get(workspace.id)!;
          const { profile, domains, preset } = event.assignment;
          if (profile) await validateProfile(profile, workspace.id, workspace.path);
          for (const domain of domains ?? [])
            if (!catalog.domains.includes(domain)) throw new Error(`Unknown domain: ${domain}`);
          if (preset && !catalog.presets.includes(preset)) throw new Error(`Unknown preset: ${preset}`);
          if (preset && (event.workflow || event.action) && !catalog.calendarPresets.has(preset))
            throw new Error(`Preset '${preset}' does not include the calendar layer.`);
        },
        abort: (eventId) => dispatcher.cancel(eventId),
        startChange: async ({ eventId, workspaceId, cwd, name, prompt }) => {
          if (!sessions.prompt)
            throw new CalendarRequestError({ message: 'This host cannot prompt new sessions.', status: 409 });
          const session = await sessions.create({ workspaceId, cwd, name });
          changes.set(session.sessionId, eventId);
          await sessions.prompt(session.sessionId, prompt);
          return { sessionId: session.sessionId };
        },
      });
      // One event through an owner's visibility rule, on this host only, with the scope of its saved owner.
      const hostPair = createCalendarHostPair({ ports: pairs, store, forOwner: (target) => forOwner(target).scope });
      const reachEvent = async (viewer: CalendarOwner, eventId: string) => {
        const event = await store.get(eventId);
        if (!event || !calendarVisible(viewer, event) || event.homeHostId !== store.hostId) return undefined;
        return { event, scope: forOwner(event.owner).scope };
      };
      return {
        scope,
        sessionDeleted: (sessionId) => cleanup.sessionDeleted(sessionId),
        ownerDeleted: (deleted) => cleanup.ownerDeleted(deleted),
        workspaceDeleted: (workspaceId) => cleanup.workspaceDeleted(workspaceId),
        // Host API writes resolve the saved owner without reviving its session. Scoped services keep their write fences.
        api: createCalendarApi(
          scope,
          onError,
          owner.level === 'global'
            ? async (id) => {
                const event = await store.get(id);
                if (!event) throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
                return forOwner(event.owner).scope;
              }
            : undefined,
          store,
          (federatedOwner) => forOwner(federatedOwner).scope,
          undefined,
          hostPair,
        ),
        executors,
        notices,
        store: executionStore,
        forOwner,
        hostPair,
        hostId: () => client.hostId() ?? store.hostId,
        // Central is authoritative while it is active: a failed or unsupported central query is unavailable, never
        // empty, and never answered from the local store alone. Events saved locally before central stay included.
        ownedSchedule: () => {
          const centralEnabled = central.enabled();
          const hostId = client.hostId();
          return readOwnedSchedule(owner, [
            {
              list: () => scope.listOwned(),
              busy: (id) => hasOpenCalendarOccurrence(id, (cursor) => scope.history(id, cursor)),
            },
            ...(centralEnabled && owner.level !== 'global'
              ? [
                  {
                    list: async () => {
                      if (!hostId) throw new Error('Central Calendar identity is unavailable.');
                      const events = await central.call('listOwned', []);
                      if (client.hostId() !== hostId || !central.enabled() || !Array.isArray(events))
                        throw new Error('Central Calendar event list is unavailable.');
                      const exactOwner = { ...owner, hostId };
                      return events.flatMap((event) => {
                        if (!Check(CalendarEventSchema, event))
                          throw new Error('Central Calendar returned an invalid event.');
                        // Central qualifies the same session owner with its enrolled host ID.
                        return sameCalendarOwner(exactOwner, event.owner) ? [{ ...event, owner } as CalendarEvent] : [];
                      });
                    },
                    busy: (id: string) =>
                      hasOpenCalendarOccurrence(id, async (cursor) => {
                        const page = await central.call('history', cursor === undefined ? [id] : [id, cursor]);
                        if (client.hostId() !== hostId || !central.enabled())
                          throw new Error('Central Calendar identity changed.');
                        return page;
                      }),
                  },
                ]
              : []),
          ]);
        },
        isTrustedAssistantSession: trustedAssistantSession,
        coordinationOwner({ sessionId, workspaceId }) {
          const session = directory.sessions().find((entry) => entry.sessionId === sessionId);
          if (
            session?.workspaceId !== workspaceId ||
            session.sessionContext?.provenance !== COORDINATOR_SESSION_PROVENANCE
          )
            return undefined;
          return sessions.homeWorkspaceId?.() === workspaceId
            ? { level: 'global', principal: client.owner?.() }
            : { level: 'workspace', workspaceId };
        },
        async coordinated(session, eventId) {
          const coordinator = this.coordinationOwner?.(session);
          return coordinator && reachEvent(coordinator, eventId);
        },
        // Administration reads at this host's principal level.
        administrationOwner: () => ({
          level: 'global',
          principal: client.owner?.(),
        }),
        assistantSession,
        async saveFollowUps(prompts, sessionId, checkCaller) {
          if (!prompts.length) throw new Error('No follow-ups were reviewed.');
          const creating = !('id' in prompts[0]!);
          const check = () => {
            checkCaller();
            if (creating && client.owner?.())
              throw new Error('Central Calendar does not support assistant follow-ups.');
            for (const event of prompts) {
              const creator = event.createdBy;
              if (
                !creator?.profile ||
                !creator.workspaceId ||
                assistantSession(creator.workspaceId, creator.profile) !== sessionId
              )
                throw new Error('Calendar assistant changed. Nothing ran.');
              if (creating && sessionReadiness.get(creator.sessionId)?.selection?.().profile !== creator.profile)
                throw new Error('The creator profile changed. Nothing ran.');
            }
          };
          check();
          await sessionReadiness.get(sessionId)?.ready?.();
          const saved = await store.saveFollowUps(prompts, sessionId, check);
          const action = creating ? 'create' : 'update';
          for (const event of saved) {
            await recordCalendarAudit(
              options.auditTrail ?? hostAudit,
              {
                resource: await calendarAuditResource(event),
                action,
                producer: CALENDAR_AUDIT_PRODUCER,
                mutationKey: calendarAuditMutationKey(action, event.id, event.revision),
                revisionRef: String(event.revision),
              },
              invocation,
            );
          }
          await scheduler.changed().catch(onError);
          return saved;
        },
        async administered(eventId) {
          const reached = await reachEvent({ level: 'global', principal: client.owner?.() }, eventId);
          return reached && { ...reached, deleteCancelled: () => store.deleteCancelled(reached.event) };
        },
        async changeScope(sessionId, eventId) {
          const event = changes.get(sessionId) === eventId ? await store.get(eventId) : undefined;
          return event && forOwner(event.owner).scope;
        },
      };
    };
    const workerSetup = async (context: CalendarVerifiedWorkerContext, occurrence: CalendarOccurrence) => {
      const event = occurrence.centralJob?.snapshot.event;
      const principal = client.owner?.();
      const job = event?.centralJob;
      const sourceWorkspace =
        job?.origin.workspaceId ?? (job?.origin.owner.level !== 'global' ? job?.origin.owner.workspaceId : undefined);
      if (
        !event ||
        !job ||
        !principal ||
        context.hostId !== client.hostId() ||
        context.principal.issuer !== principal.issuer ||
        context.principal.subject !== principal.subject ||
        sourceWorkspace !== context.workspaceId ||
        job.lane.securityScope !== context.securityScope ||
        job.lane.setupDigest !== context.setupDigest ||
        canonicalCalendarJson(job.lane) !== canonicalCalendarJson(occurrence.centralJob!.lane)
      )
        return undefined;
      const portable = job.portable === true;
      if (
        portable
          ? job.lane.targetHostId !== undefined || event.target.kind !== 'newSession' || !event.assignment?.profile
          : job.lane.targetHostId !== context.hostId
      )
        return undefined;
      const workflowOwner = calendarWorkflowLauncher(event, context.hostId);
      if (
        workflowOwner &&
        (canonicalCalendarJson(job.origin.principal) !== canonicalCalendarJson(context.principal) ||
          !sameCalendarOwner(job.origin.owner, event.owner))
      )
        return undefined;
      return selectSetup({
        digest: context.setupDigest,
        assignment: event.assignment,
        portable,
        ...(workflowOwner
          ? { sessionId: workflowOwner, workspaceId: context.workspaceId }
          : !portable
            ? event.target.kind === 'existingSession'
              ? { sessionId: event.target.sessionId }
              : { workspaceId: event.target.workspaceId }
            : {}),
      });
    };
    let jobs: Queue.Queue<Effect.Effect<void>>;
    const worker = await createCalendarQueueWorker({
      launch: (job) => {
        Queue.offerUnsafe(jobs, job);
      },
      runExit: (work) => invocation.runExit(work),
      now,
      database,
      onError,
      onNotice,
      call: async (context, request) => {
        const authority = (await client.calendarAuthorities!()).find(
          (entry) =>
            entry.workspaceId === context.workspaceId &&
            entry.securityScope === context.securityScope &&
            entry.setupDigest === context.setupDigest,
        );
        if (!authority) throw new Error('Central Calendar worker consent unavailable.');
        return (await client.calendarWorker!(request, authority.workId)) as
          | CalendarWorkerReceiveReply
          | CalendarWorkerDecision;
      },
      ready: async (context, occurrence) => !!(await workerSetup(context, occurrence)),
      execute: async (occurrence, signal, context) => {
        const snapshot = occurrence.centralJob!.snapshot.event;
        const selected = await workerSetup(context, occurrence);
        if (!selected) throw new Error('Calendar worker setup is unavailable.');
        const portable = snapshot.centralJob?.portable === true;
        const workflowOwner = calendarWorkflowLauncher(snapshot, context.hostId);
        const fence = async (runtime: LiveSetup) => {
          const admitted = (await client.calendarAuthorities!()).some(
            (entry) =>
              entry.workspaceId === context.workspaceId &&
              entry.securityScope === context.securityScope &&
              entry.setupDigest === context.setupDigest,
          );
          if (!admitted) throw new Error('Central Calendar worker consent unavailable.');
          await checkSetup(runtime, signal);
          const principal = client.owner?.();
          if (
            context.hostId !== client.hostId() ||
            principal?.issuer !== context.principal.issuer ||
            principal.subject !== context.principal.subject
          )
            throw new Error('The Calendar worker identity changed.');
        };
        const target = snapshot.target;
        if (target.kind === 'newSession') await directory.validateCwd(portable ? selected : target);
        await fence(selected);
        let sessionId: string;
        let created = false;
        if (workflowOwner) {
          if (selected.sessionId !== workflowOwner) throw new Error('Calendar workflow owner is unavailable.');
          sessionId = workflowOwner;
          const recipient = await launcher.resolveCreator(selected.workspaceId, {
            trusted: true,
            owner: snapshot.owner,
            ...(snapshot.createdBy ? { createdBy: snapshot.createdBy } : {}),
          });
          await fence(selected);
          if (recipient)
            await store.openNotice({
              occurrenceId: occurrence.id,
              eventId: occurrence.eventId,
              recipient: { sessionId: recipient.sessionId, workspaceId: selected.workspaceId },
              title: snapshot.title,
            });
        } else if (target.kind === 'existingSession') {
          sessionId = selected.sessionId;
          const outcome = await sessions.revive!(sessionId, { automatic: true });
          if (outcome === 'paused') throw new Error('Automatic Calendar session revival is paused.');
          if (outcome === 'not_found') throw new Error('Calendar target session is unavailable.');
        } else {
          const sameHostOrigin = snapshot.centralJob?.origin.hostId === client.hostId();
          const placed = await launcher.place({
            workspaceId: portable ? selected.workspaceId : target.workspaceId,
            cwd: portable ? selected.cwd : target.cwd,
            name: snapshot.title,
            selection: selected.setup.assignment,
            ...(portable
              ? { startedByOf: selected.sessionId }
              : snapshot.owner.level === 'session' && sameHostOrigin
                ? { startedByOf: snapshot.owner.sessionId }
                : {}),
            // Portable and remote origins keep the top-level launch; only this authenticated host can name a creator.
            ...(!portable
              ? {
                  origin: {
                    trusted: sameHostOrigin,
                    owner: snapshot.owner,
                    ...(snapshot.createdBy ? { createdBy: snapshot.createdBy } : {}),
                  },
                }
              : {}),
          });
          sessionId = placed.session.sessionId;
          created = true;
          // Only a same-host, non-portable run names a verified recipient; its notice commits with the inbox result.
          if (placed.recipient)
            await store.openNotice({
              occurrenceId: occurrence.id,
              eventId: occurrence.eventId,
              recipient: placed.recipient,
              childSessionId: sessionId,
              title: snapshot.title,
            });
        }
        const event: CalendarEvent = {
          ...snapshot,
          assignment: target.kind === 'newSession' ? selected.setup.assignment : snapshot.assignment,
          ...(portable
            ? {
                target: {
                  kind: 'newSession' as const,
                  workspaceId: selected.workspaceId,
                  cwd: selected.cwd,
                },
              }
            : {}),
          id: occurrence.eventId,
          revision: occurrence.revision,
          homeHostId: 'central',
          status: 'active',
          nextDueAt: null,
          createdAt: occurrence.createdAt,
          updatedAt: occurrence.updatedAt,
        };
        centralOccurrences.set(occurrence.id, {
          ...occurrence,
          state: 'running',
          sessionId,
        });
        try {
          signal.throwIfAborted();
          await checkSetup(selected, signal);
          const targetSetup = await readLiveSetup(sessionId);
          if (
            !targetSetup ||
            targetSetup.setup.digest !== selected.setup.digest ||
            canonicalCalendarJson(targetSetup.setup.assignment) !== canonicalCalendarJson(selected.setup.assignment)
          )
            throw new Error('Calendar target session setup is unavailable or changed.');
          await fence(targetSetup);
          if (event.prompt !== undefined) {
            const receipt = await sessions.prompt!(sessionId, event.prompt);
            await receipt.settled;
            return { state: 'succeeded', sessionId };
          }
          const executor = executors.get(sessionId);
          if (!executor) throw new Error('Calendar executor is not ready in this session.');
          const result = await executor.run({
            event,
            occurrence: centralOccurrences.get(occurrence.id)!,
            signal,
          });
          return {
            ...result,
            state: result.state === 'failed' || result.state === 'interrupted' ? result.state : 'succeeded',
            sessionId,
          };
        } finally {
          centralOccurrences.delete(occurrence.id);
          if (created && !event.workflow) sleepers.add(sessionId);
        }
      },
    });
    const report = (error: unknown) => Effect.sync(() => onError(error));
    const pollWorker = Effect.gen(function* () {
      const principal = client.owner?.();
      const hostId = client.hostId();
      if (!principal || !hostId) return;
      yield* Effect.tryPromise({ try: () => worker.resume(), catch: (cause) => new Cause.UnknownError(cause) });
      const authorities = yield* Effect.tryPromise({
        try: () => client.calendarAuthorities!(),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      const lanes = authorities.flatMap((authority) => [false, true].map((portable) => ({ authority, portable })));
      yield* Effect.forEach(
        lanes,
        ({ authority, portable }) =>
          Effect.gen(function* () {
            const setup = yield* Effect.tryPromise({
              try: () =>
                selectSetup({
                  digest: authority.setupDigest,
                  ...(portable ? { portable: true } : { workspaceId: authority.workspaceId }),
                }),
              catch: (cause) => new Cause.UnknownError(cause),
            });
            if (!setup) return;
            const lane = { securityScope: authority.securityScope, setupDigest: authority.setupDigest };
            yield* Effect.tryPromise({
              try: () =>
                worker.receive(
                  { hostId, principal, workspaceId: authority.workspaceId, ...lane },
                  { ...lane, ...(!portable ? { targetHostId: hostId } : {}) },
                ),
              catch: (cause) => new Cause.UnknownError(cause),
            });
          }).pipe(Effect.catch(report)),
        { concurrency: 8, discard: true },
      );
    }).pipe(Effect.catch(report));
    const background = Effect.gen(function* () {
      yield* Effect.forkScoped(notices.processEffect.pipe(Effect.catch(report)));
      jobs = yield* Queue.unbounded<Effect.Effect<void>>();
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const job = yield* Queue.take(jobs);
            yield* Effect.forkScoped(job);
          }),
        ),
      );
      yield* Effect.forkScoped(alarm.run(() => scheduler.tick(), onError));
      yield* Effect.forkScoped(noticeAlarm.run(() => notices.process(), onError));
      // Independent schedules: an unavailable lane cannot delay reports or idle release.
      for (const task of [
        pollWorker,
        Effect.tryPromise({ try: () => notices.retry(), catch: (cause) => new Cause.UnknownError(cause) }).pipe(
          Effect.catch(report),
        ),
        Effect.tryPromise({ try: releaseSleepers, catch: (cause) => new Cause.UnknownError(cause) }).pipe(
          Effect.catch(report),
        ),
      ]) {
        yield* Effect.forkScoped(task.pipe(Effect.repeat(Schedule.spaced(15_000))));
      }
    });
    const value = forOwner({ level: 'global' });
    const removals = [await serverScope.provide(CALENDAR_ROOT_SERVICE, value)];
    return {
      value,
      start: () => scheduler.start(),
      background,
      dispose: async () => {
        lifetime.abort();
        scheduler.stop();
        worker.close();
        dispatcher.dispose();
        await cleanup.dispose();
        notices.dispose();
        await store.close();
        for (const remove of removals.reverse()) await remove();
        releaseFollowers();
      },
    };
  } catch (error) {
    releaseFollowers();
    throw error;
  }
}
