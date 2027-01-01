import { createPoReadinessCoordinator, PO_READINESS_CONTRACT } from '@agimon-ai/po-config/readiness';
import {
  PO_BACKGROUND_WORK_CONTRACT,
  type BackgroundWorkProviderHandle,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';
import { PO_CHILD_SESSION_CONTRACT } from '@agimon-ai/po-core/childSession';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '@agimon-ai/po-core/contextContributions';
import { PO_PLAN_CONTEXT_CONTRACT, PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { operationalQuery } from '@agimon-ai/po-core/intelligence';
import { PO_INTELLIGENCE_AUTHORITY_CONTRACT, PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { stallEvidenceQuery } from '@agimon-ai/po-core/notification';
import { PO_PERSON_TIME_ZONE_CONTRACT } from '@agimon-ai/po-core/personTimeZone';
import {
  defineRoot,
  defineService,
  type PoRootIdentity,
  PoInvocation,
  runCleanups,
} from '@agimon-ai/po-core/pluginAbi';
import {
  defineServiceContract,
  PO_FS_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_DELEGATION_CONTRACT } from '@agimon-ai/po-session/delegation';
import { PO_WAKE_RECORDS_CONTRACT, type PoWakeRecordsService } from '@agimon-ai/po-wake/wakeRecords';
import { Context, Effect, Logger, Path, Semaphore } from 'effect';

import { PO_TASK_CONTRACT, PO_TASK_OBLIGATION_CONTRACT } from '../../../../schemas/taskService';
import { getDelegationTimeoutMs, getMaxTasks, getStoreTtlMs } from '../../../../services/config';
import { createTaskContextContribution } from '../../../../services/contextContribution';
import { BACKGROUND_WORK_PROVIDER, DelegationManager, makeDeliveryCoordination } from '../../../../services/delegation';
import { createNodeDelegationPlatform } from '../../../../services/delegationPlatform';
import { createTaskIntelligenceContributor } from '../../../../services/intelligenceContribution';
import { taskSource } from '../../../../services/operationalSource';
import { hasStorePathOverride, resolveSessionKey, createStoreSweeper } from '../../../../services/paths';
import { createRoutineNamespace } from '../../../../services/routineNamespace';
import { mountTaskSpaceArtifactLinks } from '../../../../services/spaceArtifactLinks';
import { TaskCredits } from '../../../../services/taskCredits';
import { TaskProgressReaders } from '../../../../services/taskCredits/progress';
import { createTaskNamespace } from '../../../../services/taskNamespace';
import { createTaskObligationService, type TaskObligationService } from '../../../../services/taskObligation';
import { taskProjectionCache } from '../../../../services/taskProjection';
import { createTaskReminderDelivery, reminderItems } from '../../../../services/taskReminder';
import { TaskRepository } from '../../../../services/taskRepository';
import { createTaskService } from '../../../../services/taskService';
import type { TaskService } from '../../../../services/taskService/type';
import { TaskStore } from '../../../../services/taskStore';
import { completionOrigin } from '../../../../services/taskStore/completions';
import { createTimeboxWakeProvider, overdueReviews } from '../../../../services/timeboxWake';
import { transcriptDrain } from '../../../../services/transcriptDrain';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { TASK_EVENT, type TaskEventName, type TaskFailureReporter } from '../../../../types/telemetry';
import { TASKS_CHANNEL_TYPE } from '../../../../types/webTasks';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const SESSION_ROOT_ID = '@agimon-ai/po-task/session';
// Like po-browse, expose only the service from the root layer already mounted beneath it.
const SessionRootValue = Context.Service<
  PoRootIdentity<typeof SESSION_ROOT_ID>,
  { service: TaskService; obligations: TaskObligationService }
>(SESSION_ROOT_ID);
const readService = Effect.map(SessionRootValue, (root) => root.service) as unknown as Effect.Effect<TaskService>;
const obligations = Effect.map(
  SessionRootValue,
  (root) => root.obligations,
) as unknown as Effect.Effect<TaskObligationService>;
const SOURCE = '@agimon-ai/po-task';
/** Narrow restated reader for the ready applied profile snapshot (no `@agimon-ai/po-profile` dependency). */
interface ProfilePlaybookReader {
  readApplied?(): { readonly profileName?: string; readonly playbookHash?: string } | undefined;
}

/** Structural key for po-profile's optional session runtime, resolved by name. */
const PROFILE_RUNTIME_CONTRACT = defineServiceContract<ProfilePlaybookReader>()('po/profile-runtime', {
  scope: 'session',
  description: 'The ready applied profile snapshot, read for playbook sufficiency and review tokens.',
});
/** Narrow restated reader for po-routine's pure inspection service (no `@agimon-ai/po-routine` dependency). */
interface RoutineInspectionReader {
  inspect(): Promise<unknown>;
}
/** Structural key for po-routine's optional session inspection contract, resolved by name. */
const PO_ROUTINE_CONTRACT = defineServiceContract<RoutineInspectionReader>()('po/routine', {
  scope: 'session',
  description: 'Inspect applied profile routines without reconciling or mutating tasks.',
});

// Match the headless hub notice queue.
const MAX_PENDING_NOTICES = 64;

/** The notification body: one line, since `client.notify` collapses the rest anyway. */
function headlineOf(content: string): string {
  return content.split('\n').find((line) => line.trim().length > 0) ?? content;
}

const root = defineRoot(
  Effect.gen(function* () {
    const host = yield* PoHeadlessHost;
    const planner = yield* WorkspaceEngine;
    const repository = yield* TaskRepository;
    const serverHost = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const lifetime = new AbortController();
    const pluginSignal = lifetime.signal;
    const path = yield* Path.Path;
    const fileSystem = scope.resolve(PO_FS_CONTRACT);
    const hostProcess = scope.resolve(PO_HOST_PROCESS_CONTRACT);
    const sweepStoreFilesOnce = createStoreSweeper(path, fileSystem, hostProcess);
    const execution = host.context;
    if (serverHost.context.directEvents === undefined)
      throw new Error('Task server plugin requires the session direct event bus.');
    const directEvents = serverHost.context.directEvents;
    const record = (level: 'Error' | 'Warn' | 'Info', event: TaskEventName, fields: Record<string, unknown> = {}) => {
      void invocation.runExit(
        Effect.logWithLevel(level)(event).pipe(
          Effect.annotateLogs(fields),
          Effect.updateService(
            Logger.CurrentLoggers,
            (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
          ),
          // Telemetry is best-effort: drop a failed host log without retrying work or logging back into the exporter.
          Effect.ignoreCause,
        ),
        { signal: pluginSignal },
      );
    };
    const errorFields = (error: unknown): Record<string, string | number | boolean> => {
      if (error instanceof Error) {
        const fields: Record<string, string | number | boolean> = {
          'error.type': error.name || 'Error',
        };
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' || typeof code === 'number') {
          fields['error.code'] = code;
        }
        return fields;
      }
      if (error === undefined || error === null) return {};
      return { 'error.type': typeof error };
    };
    const report: TaskFailureReporter = {
      error: (event, error, attributes) => record('Error', event, { ...attributes, ...errorFields(error) }),
      warn: (event, error, attributes) => record('Warn', event, { ...attributes, ...errorFields(error) }),
      event: (event, attributes) => record('Info', event, attributes),
    };
    let active = true;
    let disposed = false;
    let generation = 0;
    let currentSessionId = execution.sessionId;
    let unwatch: (() => void) | undefined;
    let backgroundService: PoBackgroundWorkService | undefined;
    let background: BackgroundWorkProviderHandle | undefined;
    let wakeRecords: PoWakeRecordsService | undefined;
    let profileRuntime: ProfilePlaybookReader | undefined;
    let startup: Promise<void> = Promise.resolve();
    let startupAbort = new AbortController();
    const runReadiness = Effect.runPromiseWith(yield* Effect.context<never>());
    const ownedReadiness = createPoReadinessCoordinator({
      runEffect: runReadiness,
      notify: (notification) =>
        execution.client.notify({
          body: notification.error?.message ?? notification.diagnostics.join('; '),
          level: 'warning',
        }),
    });
    const refresh = (): void => {
      if (!active || disposed) return;
      execution.client.setStatus(SOURCE, `tasks: ${store.snapshot.tasks.length}`);
      background?.update();
    };
    const registerBackground = (): void => {
      if (!active || disposed || !backgroundService || background) return;
      background = backgroundService.register({
        provider: BACKGROUND_WORK_PROVIDER,
        listActiveWork: () => (active && !disposed ? manager.listActiveWork() : []),
      });
    };
    const maxTasks = getMaxTasks(execution.environment);
    // Read per write, so a profile or device zone change applies to the next timebox set.
    const timeZone = (): string | undefined => scope.resolve(PO_PERSON_TIME_ZONE_CONTRACT)?.read()?.timeZone;
    const profileKey = (): string | undefined => {
      const applied = profileRuntime?.readApplied?.();
      return applied?.profileName && applied.playbookHash
        ? `${applied.profileName}:${applied.playbookHash}`
        : undefined;
    };
    const store = new TaskStore({
      completionOrigin: (sessionId) =>
        completionOrigin(serverHost.context.workspaceId, sessionId, scope.resolve(PO_POSITIONS_CONTRACT)),
      path,
      invocation,
      signal: pluginSignal,
      cwd: execution.cwd,
      env: execution.environment,
      report,
      fileSystem,
      hostProcess,
      homeDirectory: serverHost.context.homeDirectory,
    });
    store.configureSession(resolveSessionKey(execution.sessionId, execution.environment));
    // Same-process hub listeners reuse the session API's revision cache, not a second task index.
    let project = taskProjectionCache();
    const publishGraph = (readable = true) =>
      directEvents.publish(TASKS_CHANNEL_TYPE, execution.sessionId, {
        document: readable ? store.snapshot : undefined,
        project,
      });
    const readGraph = async () => {
      if (!active || disposed) return undefined;
      const ownGeneration = generation;
      const graph = await repository.readGraph({ store, project }).catch((error: unknown) => {
        report.warn(TASK_EVENT.storeReadFailed, error);
        return undefined;
      });
      return active && !disposed && ownGeneration === generation ? graph : undefined;
    };
    const admissions = yield* Semaphore.make(1);
    const newSinks = () => ({
      toast: Promise.resolve(),
      pendingToasts: 0,
      warning: Promise.resolve(),
      pendingWarnings: 0,
    });
    let sinks = newSinks();
    let copyOwner: AbortController | undefined;
    function ownCopies(sessionId: string) {
      copyOwner?.abort();
      copyOwner = new AbortController();
      return transcriptDrain({
        invocation,
        store,
        sessionId,
        signal: copyOwner.signal,
        append: execution.session.appendCustomEntryOnce?.bind(execution.session),
        report: (status) => record('Error', TASK_EVENT.transcriptDeferred, status),
      });
    }
    let kick = ownCopies(execution.sessionId);
    function recoverCopies() {
      if (active && !disposed && store.transcriptCount !== 0) kick();
    }
    const delivery = yield* makeDeliveryCoordination(() => startupAbort.signal);
    const manager = new DelegationManager({
      store,
      cwd: execution.cwd,
      platform: createNodeDelegationPlatform(path, execution.environment, hostProcess),
      getSessionId: () => execution.sessionId,
      getConversationId: () => execution.session.conversationId,
      getPlanContext: () => {
        const plan = scope.resolve(PO_PLAN_CONTEXT_CONTRACT)?.snapshot();
        return {
          modes: [...(execution.selection.state?.['mode'] ?? [])],
          ...(plan?.active && plan.flavor ? { planFlavor: plan.flavor } : {}),
        };
      },
      canWake: () => execution.session.admitMessage !== undefined || execution.session.admitPrompt !== undefined,
      report,
      childSessions: () => scope.resolve(PO_CHILD_SESSION_CONTRACT),
      delivery,
      onTranscriptQueued: recoverCopies,
      notify: async (message, options) => {
        const ownGeneration = generation;
        const lane = execution.session.conversationId;
        const binding = copyOwner;
        const isCurrent = (): boolean =>
          active &&
          !disposed &&
          !pluginSignal.aborted &&
          !invocation.background?.signal.aborted &&
          generation === ownGeneration &&
          binding === copyOwner &&
          lane === execution.session.conversationId;
        const owner = sinks;
        const writeFailed = () => record('Error', TASK_EVENT.notificationFailed);
        // Best-effort operator notices never consume a durable delivery slot.
        const toast = (write: () => Promise<unknown>) => {
          if (!isCurrent() || owner.pendingToasts >= MAX_PENDING_NOTICES) return;
          owner.pendingToasts++;
          owner.toast = owner.toast
            .then(async () => {
              if (isCurrent()) await write();
            })
            .catch(writeFailed)
            .finally(() => {
              owner.pendingToasts--;
            });
        };
        const send = async () => {
          if (!isCurrent()) return 'pending' as const;
          toast(async () => {
            const notice = message.notice;
            // A failed or timed-out run is a warning the person may act on from the phone;
            // `ref` lets the client open the task without parsing translated text.
            await execution.client.notify({
              body: headlineOf(message.content),
              level: notice?.level ?? 'info',
              ...(notice
                ? {
                    ref: { kind: 'task', id: `${execution.sessionId}:${notice.taskId}` },
                    localization: { body: { key: notice.key, fallback: notice.fallback, vars: notice.vars } },
                  }
                : {}),
            });
          });
          if (options?.transcriptQueued) kick();
          else if (owner.pendingWarnings < MAX_PENDING_NOTICES) {
            // An unsaved-result warning has no committed claim. Keep it best effort and
            // independent of the durable worker; never manufacture a recovery key for it.
            owner.pendingWarnings++;
            owner.warning = owner.warning
              .then(async () => {
                if (isCurrent())
                  await execution.session.appendCustomEntry(
                    message.customType,
                    { content: message.content },
                    ...(message.metadata ? [{ metadata: message.metadata }] : []),
                  );
              })
              .catch(writeFailed)
              .finally(() => {
                owner.pendingWarnings--;
              });
          } else writeFailed();
          // Only admitted input reaches both idle and busy lanes. Serialize admissions, not turns.
          if (!isCurrent() || options?.triggerTurn === false) return 'pending' as const;
          const { session } = execution;
          if (!session.admitMessage && !session.admitPrompt) {
            record('Error', TASK_EVENT.notificationFailed);
            return 'pending' as const;
          }
          try {
            // The person did not write a result, so the transcript shows its headline; the agent reads it whole.
            if (session.admitMessage)
              await session.admitMessage(
                {
                  type: message.customType,
                  text: message.content,
                  display: true,
                  details: { notice: headlineOf(message.content) },
                  ...(message.metadata ? { metadata: message.metadata } : {}),
                },
                'followUp',
                options?.requestId,
                undefined,
                { peerQueued: true },
              );
            else
              await session.admitPrompt!(message.content, 'followUp', undefined, options?.requestId, undefined, {
                peerQueued: true,
                ...(message.metadata ? { metadata: message.metadata } : {}),
              });
            return 'admitted' as const;
          } catch (error) {
            if (message.notice) record('Error', TASK_EVENT.notificationFailed);
            else report.warn(TASK_EVENT.notificationFailed, error);
            toast(async () => execution.client.notify({ body: String(error), level: 'warning' }));
            return 'uncertain' as const;
          }
        };
        // Cancel waiters on generation changes or admission close, but preserve the actual result once a wake crosses the host boundary.
        const signal = invocation.background
          ? AbortSignal.any([startupAbort.signal, invocation.background.signal])
          : startupAbort.signal;
        let admission: ReturnType<typeof send> | undefined;
        await invocation.runExit(
          admissions.withPermit(
            Effect.gen(function* () {
              if (signal.aborted || !isCurrent()) return;
              const current = send();
              admission = current;
              yield* Effect.callback<void>((resume) => {
                let done = false;
                const settle = () => {
                  if (done) return;
                  done = true;
                  resume(Effect.void);
                };
                void current.then(settle, settle);
                return Effect.sync(() => {
                  done = true;
                });
              });
            }),
          ),
          { signal },
        );
        return admission ?? ('pending' as const);
      },
      onChange: refresh,
      runTimeoutMs: getDelegationTimeoutMs(execution.environment),
      onNotifyError: (error) => {
        record('Error', TASK_EVENT.notificationFailed);
        if (active && !disposed) void execution.client.notify({ body: String(error), level: 'warning' });
      },
    });
    const reminder = createTaskReminderDelivery(
      (now) => (active && !disposed ? reminderItems(store.snapshot.tasks, now, timeZone()) : []),
      (error) => report.warn(TASK_EVENT.reminderFailed, error),
    );
    let creditReady = false;
    let creditChanged: (() => void) | undefined;
    const stops: (() => void)[] = [];
    stops.push(
      scope.follow(TaskProgressReaders, (progress) =>
        progress.attach(() => {
          if (!active || disposed || !creditReady || pluginSignal.aborted) return;
          const origin = completionOrigin(
            serverHost.context.workspaceId,
            currentSessionId,
            scope.resolve(PO_POSITIONS_CONTRACT),
          );
          if (!('positionId' in origin)) return;
          return { ...origin, project: () => project(store.snapshot) };
        }),
      ),
      scope.follow(TaskCredits, (credits) => {
        const registration = credits.attach(() => {
          if (!active || disposed || !creditReady || pluginSignal.aborted) return;
          try {
            const authority = scope.resolve(PO_INTELLIGENCE_AUTHORITY_CONTRACT)?.resolve();
            if (!authority?.workspaceId || authority.sessionId !== currentSessionId) return;
            const document = store.snapshot;
            const applied = profileRuntime?.readApplied?.();
            return {
              workspaceId: authority.workspaceId,
              sessionId: currentSessionId,
              seatId: authority.seatId,
              organizational: authority.lane === 'organizational',
              document,
              covered: !!applied && !!store.coverageHook && !store.coverageHook(document.tasks)?.setup,
            };
          } catch {
            return undefined;
          }
        });
        creditChanged = () => registration.changed();
        return () => {
          creditChanged = undefined;
          registration.dispose();
        };
      }),
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const binding = new AbortController();
        const namespace = createTaskNamespace({
          store,
          manager,
          maxTasks,
          timeZone,
          profileKey,
          sessionId: execution.sessionId,
          signal: AbortSignal.any([binding.signal, pluginSignal]),
          assertAvailable: () => {
            if (!active || disposed || pluginSignal.aborted) throw new Error('Task session is unavailable.');
            host.assertActive(SOURCE);
          },
        });
        const registration = codemode.register(SOURCE, namespace);
        try {
          const restriction = host.registerToolRestriction({ excludedTools: ['task'] });
          return () => {
            binding.abort();
            try {
              restriction.dispose();
            } finally {
              registration.dispose();
            }
          };
        } catch (error) {
          binding.abort();
          registration.dispose();
          throw error;
        }
      }),
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) =>
        scope.follow(PO_ROUTINE_CONTRACT, (routine) => {
          const binding = new AbortController();
          const namespace = createRoutineNamespace({
            sessionId: execution.sessionId,
            inspect: () => routine.inspect(),
            signal: AbortSignal.any([binding.signal, pluginSignal]),
            assertAvailable: () => {
              if (!active || disposed || pluginSignal.aborted) throw new Error('Routine session is unavailable.');
              host.assertActive(SOURCE);
            },
          });
          const registration = codemode.register(SOURCE, namespace);
          return () => {
            binding.abort();
            registration.dispose();
          };
        }),
      ),
      scope.follow(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, (contributions) => {
        const registration = contributions.register(
          createTaskContextContribution(
            () => (active && !disposed ? store.snapshot.tasks : []),
            Date.now,
            store.activePages,
          ),
        );
        return () => registration.dispose();
      }),
      // Without po-intelligence the task graph still runs normally, so this binding is optional.
      scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
        const registration = intelligence.register(
          createTaskIntelligenceContributor({
            getDocument: () => (active && !disposed ? store.snapshot : undefined),
            getSourceContext: () => {
              if (!active || disposed || pluginSignal.aborted) return undefined;
              const authorityService = scope.resolve(PO_INTELLIGENCE_AUTHORITY_CONTRACT);
              if (!authorityService) return undefined;
              let verified;
              try {
                verified = authorityService.resolve();
              } catch {
                // Fail closed when host-verified authority is unavailable or revoked.
                return undefined;
              }
              if (verified.sessionId !== currentSessionId) return undefined;
              return Object.freeze({
                sessionId: verified.sessionId,
                sessionGeneration: verified.sessionGeneration,
                partitionKey: verified.partitionKey,
                lane: verified.lane,
                ...(verified.workspaceId !== undefined ? { workspaceId: verified.workspaceId } : {}),
                ...(verified.spaceId !== undefined ? { spaceId: verified.spaceId } : {}),
                ...(verified.parentSpaceId !== undefined ? { parentSpaceId: verified.parentSpaceId } : {}),
                ...(verified.seatId !== undefined ? { seatId: verified.seatId } : {}),
              });
            },
            isActive: () => active && !disposed && !pluginSignal.aborted,
          }),
        );
        return () => registration.dispose();
      }),
      // Register store-owned explicit task space artifact links when po-space mounts its registry.
      mountTaskSpaceArtifactLinks(scope, {
        getDocument: () => (active && !disposed ? store.snapshot : undefined),
        getSourceContext: () => {
          if (!active || disposed || pluginSignal.aborted) return undefined;
          const authorityService = scope.resolve(PO_INTELLIGENCE_AUTHORITY_CONTRACT);
          if (!authorityService) return undefined;
          let verified;
          try {
            verified = authorityService.resolve();
          } catch {
            return undefined;
          }
          if (verified.sessionId !== currentSessionId) return undefined;
          return Object.freeze({
            sessionId: verified.sessionId,
            sessionGeneration: verified.sessionGeneration,
            partitionKey: verified.partitionKey,
            lane: verified.lane,
            ...(verified.workspaceId !== undefined ? { workspaceId: verified.workspaceId } : {}),
            ...(verified.spaceId !== undefined ? { spaceId: verified.spaceId } : {}),
            ...(verified.parentSpaceId !== undefined ? { parentSpaceId: verified.parentSpaceId } : {}),
            ...(verified.seatId !== undefined ? { seatId: verified.seatId } : {}),
          });
        },
        isActive: () => active && !disposed && !pluginSignal.aborted,
      }),
      // Optional ready applied profile snapshot for playbook sufficiency & reviewToken.
      scope.follow(PROFILE_RUNTIME_CONTRACT, (reader) => {
        profileRuntime = reader;
        return () => {
          if (profileRuntime === reader) profileRuntime = undefined;
        };
      }),
      // Without po-wake nothing wakes an idle assistant for timeboxes, so this binding is optional.
      scope.follow(PO_WAKE_RECORDS_CONTRACT, (service) => {
        wakeRecords = service;
        const unregister = service.register(
          createTimeboxWakeProvider({
            tasks: () => (active && !disposed ? store.snapshot.tasks : []),
            coverage: (tasks) => (active && !disposed ? store.coverageHook?.(tasks) : undefined),
            document: () => (active && !disposed ? store.snapshot : undefined),
            profileKey,
          }),
        );
        return () => {
          if (wakeRecords === service) wakeRecords = undefined;
          unregister();
        };
      }),
      scope.follow(PO_BACKGROUND_WORK_CONTRACT, (service) => {
        backgroundService = service;
        registerBackground();
        return () => {
          if (backgroundService !== service) return;
          background?.dispose();
          background = undefined;
          backgroundService = undefined;
        };
      }),
      scope.follow(PO_DELEGATION_CONTRACT, (service) => {
        const unbind = manager.bind(scope, service);
        recoverCopies();
        return () => {
          unbind();
          if (!disposed && active) {
            kick = ownCopies(execution.sessionId);
            recoverCopies();
          }
        };
      }),
    );
    const activity = host.registerActivity({
      name: SOURCE,
      async start(activityContext) {
        if (disposed) throw new Error('Task session is disposed.');
        active = true;
        const ownGeneration = ++generation;
        project = taskProjectionCache();
        startupAbort.abort();
        copyOwner?.abort();
        const controller = new AbortController();
        startupAbort = controller;
        sinks = newSinks();
        await Promise.allSettled([startup]);
        const coordinator = scope.resolve(PO_READINESS_CONTRACT) ?? ownedReadiness;
        const handle = coordinator.start(SOURCE, `${execution.sessionId}:${ownGeneration}`, async (signal) => {
          const isCurrent = (): boolean =>
            !disposed &&
            !pluginSignal.aborted &&
            active &&
            generation === ownGeneration &&
            !signal.aborted &&
            !controller.signal.aborted;
          const diagnostics: string[] = [];
          const measure = async <T>(stage: string, operation: () => Promise<T>): Promise<T> => {
            const started = performance.now();
            try {
              return await operation();
            } finally {
              report.event(TASK_EVENT.sessionStartStep, {
                session_id: activityContext.sessionId,
                'task.stage': stage,
                duration_ms: performance.now() - started,
              });
            }
          };
          const degrade = async (stage: string, operation: () => Promise<unknown>): Promise<void> => {
            try {
              await measure(stage, operation);
            } catch (error) {
              diagnostics.push(`Task ${stage} failed: ${String(error)}`);
              report.warn(TASK_EVENT.sessionStartDegraded, error, { 'task.stage': stage });
            }
          };
          try {
            if (!isCurrent()) return { value: undefined };
            creditReady = false;
            currentSessionId = activityContext.sessionId;
            store.configureSession(resolveSessionKey(activityContext.sessionId, activityContext.environment));
            kick = ownCopies(activityContext.sessionId);
            manager.setCwd(activityContext.cwd);
            if (!isCurrent()) return { value: undefined };
            const sweep = hasStorePathOverride(activityContext.environment)
              ? undefined
              : sweepStoreFilesOnce(store.storePath, getStoreTtlMs(activityContext.environment));
            // Other sessions' archived stores are cleaned in the background, never on this session's admission.
            if (sweep)
              void measure('sibling_sweep', () => sweep).then(
                ({ errors }) => {
                  for (const error of errors) report.warn(TASK_EVENT.storeSweepFailed, new Error(error));
                },
                (error: unknown) => report.warn(TASK_EVENT.storeSweepFailed, error),
              );
            if (!isCurrent()) return { value: undefined };
            let readable = false;
            await degrade('store_read', async () => {
              // Fail-open reads retain telemetry and report only this operation's failure.
              const errors: unknown[] = [];
              await store.readAsync(isCurrent, (error) => errors.push(error));
              if (errors.length > 0) throw new Error(String(errors[0]), { cause: errors[0] });
              readable = true;
            });
            if (!isCurrent()) return { value: undefined };
            unwatch?.();
            recoverCopies();
            creditReady = readable;
            creditChanged?.();
            unwatch = store.onExternalChange(() => {
              if (isCurrent()) creditChanged?.();
              recoverCopies();
              refresh();
              if (isCurrent()) {
                publishGraph();
                wakeRecords?.notifyChanged?.();
              }
            });
            await degrade('reconcile', () => manager.reconcile(isCurrent));
            if (!isCurrent()) return { value: undefined };
            registerBackground();
            refresh();
            publishGraph(readable);
            return { value: undefined, diagnostics };
          } catch (error) {
            if (!isCurrent()) return { value: undefined };
            report.error(TASK_EVENT.sessionStartFailed, error);
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          }
        });
        startup = handle.wait();
        // Initialization failure is observable, but must not fail the session closed.
        await Promise.allSettled([startup]);
        return () => {
          if (ownGeneration !== generation) return;
          active = false;
          generation += 1;
          controller.abort();
          copyOwner?.abort();
          unwatch?.();
          unwatch = undefined;
          background?.dispose();
          background = undefined;
          manager.reset();
          execution.client.setStatus(SOURCE, undefined);
        };
      },
    });
    reminder.attach(execution.session);
    void reminder.sync();
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (disposed) return;
        disposed = true;
        copyOwner?.abort();
        lifetime.abort();
        active = false;
        generation += 1;
        startupAbort.abort();
        await Promise.allSettled([startup]);
        await runCleanups(
          [
            () => {
              for (const stop of stops.splice(0).reverse()) stop();
            },
            () => activity.dispose(),
            () => reminder.dispose(),
            () => unwatch?.(),
            () => background?.dispose(),
            () => manager.dispose(),
            () => store.dispose(),
            () => ownedReadiness.dispose(),
          ],
          'Task cleanup failed.',
        );
      }),
    );
    const service = createTaskService(store, maxTasks, () => active && !disposed, planner);
    scope.answer(
      stallEvidenceQuery('po-task'),
      (now) => async () => (active && !disposed ? overdueReviews(store.snapshot.tasks, now) : []),
    );
    scope.answer(operationalQuery('po-task'), taskSource(service));
    return {
      store,
      readGraph,
      manager,
      maxTasks,
      timeZone,
      profileKey,
      reminder,
      service,
      obligations: createTaskObligationService(store, () => active && !disposed && !manager.isChildSession, maxTasks),
    };
  }),
  {
    id: SESSION_ROOT_ID,
    services: [defineService(PO_TASK_CONTRACT, readService), defineService(PO_TASK_OBLIGATION_CONTRACT, obligations)],
    // The session registry accepts only one live owner of the active task context contribution.
    exclusive: true,
    inject: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, WorkspaceEngine, TaskRepository],
    optionalHostCapabilities: [PO_HOST_PROCESS_CONTRACT],
  },
);

export default root;
