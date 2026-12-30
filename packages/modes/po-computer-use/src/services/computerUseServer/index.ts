import {
  type PoApprovalPolicy,
  gateApproval,
  PO_APPROVAL_CONTRACT,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeRegistration } from '@agimon-ai/po-core/codemode';
import {
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessTool,
  type PoHeadlessToolResult,
  PO_COMPUTER_USE_WHEN,
} from '@agimon-ai/po-core/headless';
import {
  LIVE_ACTIVATION_CONTEXT_CONTRACT,
  type RecordingBinding,
  type RecordingState,
  type ComputerRecordingCapability,
  type ComputerControlResult,
  type ComputerControlScreen,
  type ComputerDelegate,
  type ComputerControlService,
  type LiveComputerUseService,
} from '@agimon-ai/po-core/liveDesktop';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_IPC_WORKERS_CONTRACT,
  PO_FS_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  type PoServerScopeService,
  type PoServerSurfaces,
} from '@agimon-ai/po-core/serverPlugin';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import { PO_MODE_CATALOG_CONTRACT, registerServerModes } from '@agimon-ai/po-mode';
import { defineMode, requestModeSwitch, type ModeOwner } from '@agimon-ai/po-mode';
import { Deferred, Effect, type Path, Result } from 'effect';

import {
  COMMAND_NAME,
  COMMAND_DESCRIPTION,
  COMPUTER_USE_CODEMODE_GUIDANCE,
  COMPUTER_USE_TOOL_NAMES,
  COMPUTER_USE_ACCESS,
  COMPUTER_USE_REQUEST_TOOL_NAMES,
  DELEGATED_GUIDANCE,
} from '../../constants/computerUse';
import { ComputerRefusal } from '../../dataTypes/computerBoundaryFailure';
import { modeState } from '../../models/computerUseMode';
import { LiveProposalSchema } from '../../schemas/apiContracts';
import {
  COMPUTER_USE_ARTIFACTS_CONTRACT,
  COMPUTER_USE_PROFILE_RUNTIME_CONTRACT,
} from '../../schemas/computerUseContracts';
import { SessionScriptRunner } from '../../services/computerScriptRunner';
import { DefaultComputerUseExtensionService } from '../../services/extensionService';
import type { ComputerScriptExecutionOptions } from '../../types/computerScript';
import type { ComputerUseObservation } from '../../types/computerUse';
import type { ComputerUseAction, ComputerUseObservationOptions } from '../../types/computerUse';
import { API_BASE_PATH, COMPUTER_USE_MODE_ID, COMPUTER_USE_STATUS_KEY } from '../../types/computerUseApi';
import type { ComputerUseArtifactView, ComputerUseSessionView } from '../../types/computerUseApi';
import { computerIo, runComputer, type ComputerInvocation } from '../computerEffects';
import { createComputerNamespace, createDelegatedComputerNamespace } from '../computerNamespace';
import {
  computerObservationOutput as observationOutput,
  computerScriptOutput,
  computerScriptFailure,
} from '../computerToolOutput';
import { createComputerUseApi, type ComputerInputProfile } from '../computerUseApi';
import { createComputerUseArtifacts } from '../computerUseArtifacts';
import type { ComputerUseArtifactBinding } from '../computerUseArtifacts/type';
import { createLiveDesktop, LIVE_TOOL } from '../liveDesktop';
import { liveShareable } from '../liveTargets';
import { ComputerControl } from './control';
import { desktopWriter, reviewScreen } from './reviewScreen';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

/** This package's identity for mode, activity and restriction ownership, not a status key. */
const SOURCE = '@agimon-ai/po-computer-use';
/** Runs only after the person approves the request the Fast computer use switch made. */
const RECORDING_TOOL = 'computer_fast_recording_request';

const SCRIPT_PATHS_ENV = 'PO_COMPUTER_USE_SCRIPT_PATHS';
const GUIDANCE =
  '[COMPUTER USE ACTIVE]\nUse computer_state before acting and after any action that may change the interface. Use only element refs and snapshot ids returned by computer_state. Never infer coordinates or bypass secure elements. For a Po draft, require a unique composer labelled for the exact session, not a sidebar row or chat. Focus separately, then observe focused=true and the existing value. Preserve edits. After writing once, re-read the same window, session and field and compare the entire value. Missing, empty, truncated, stale or conflicting evidence means unverified. Do not send, retype or hand off for a retry.';
const NOT_ACTIVE = 'Computer use is not active for this session.';

const COMPUTER_USE_MODEL_MAX_CHARS = 32_768;

function output(value: unknown, isError = false, options?: { trimForModel?: boolean }): PoHeadlessToolResult {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const text = options?.trimForModel
    ? trimToolText({ text: raw, maxChars: COMPUTER_USE_MODEL_MAX_CHARS, retain: 'head-tail' }).text
    : raw;
  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
    details: value,
    ...(isError ? { isError: true } : {}),
  };
}

/** What the session server reads from the plugin scope: optional contracts, resolved or followed. */
export type ComputerUseScope = Pick<PoServerScopeService, 'resolve' | 'follow'>;

/** The session surfaces the root hands to its routed files. */
export interface ComputerUseServer {
  readonly live?: LiveComputerUseService;
  readonly control?: ComputerControlService;
  readonly api?: readonly PoApi[];
  readonly tools: readonly PoHeadlessTool[];
  readonly commands: readonly PoHeadlessCommand[];
  readonly hooks?: readonly PoHeadlessHook[];
  readonly toolRestrictions?: NonNullable<PoServerSurfaces['toolRestrictions']>;
  readonly activities?: readonly PoHeadlessActivity[];
  onDispose?(): Promise<void>;
}

export function createComputerUseServer(
  host: PoHeadlessHostService,
  apiContext: PoApiContext,
  paths: Path.Path,
  scope: ComputerUseScope,
  logger: { warn(message: string, detail?: unknown): void },
  onLateGrant?: () => void,
  invocation?: ComputerInvocation,
): ComputerUseServer {
  // Language and locale are optional and may rebind while the session runs, so read them per message.
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    formatMessage(fallback, vars);
  if (!apiContext?.computerUse?.available || !apiContext.directEvents) return { tools: [], commands: [] };
  const desktop = apiContext.computerUse;
  let profileRuntime: ComputerInputProfile | undefined;
  const broker = createComputerUseApi({
    sessionId: host.context.sessionId,
    internalToken: apiContext.internalToken,
    hubToken: apiContext.hubToken,
    directEvents: apiContext.directEvents,
    invocation,
    desktop,
    onFinalizationError: (error) => logger.warn('Computer-use recording finalization failed', error),
    publishRecording: (requestId, source) => publishRecording(requestId, source),
    profileRuntime: () => profileRuntime,
    onLateGrant,
    getLiveContext: () => scope.resolve(LIVE_ACTIVATION_CONTEXT_CONTRACT),
    resolveBillingSource: (provider, model) => host.context.textCompletion?.resolveBillingSource?.(provider, model),
    privateDetails: (id, action, viewer) => live.privateDetails(id, action, viewer),
    requestLiveActivation: (proposal, signal) => live.service.requestActivation(proposal, signal),
    beforeActivate: () => {
      if (!modeSelected()) throw new Error('Enable computer use mode before requesting control.');
    },
  });
  const client = broker.sessionClient();
  const allowedScriptPaths = (host.context.environment[SCRIPT_PATHS_ENV] ?? '')
    .split(paths.sep === '\\' ? ';' : ':')
    .filter((entry) => entry.length > 0);
  const scriptRunner = (bound: typeof client) =>
    new SessionScriptRunner(
      {
        client: bound,
        allowedScriptPaths,
        scriptRoot: host.context.cwd,
      },
      host.context.environment,
      {
        path: paths,
        invocation,
        workers: scope.resolve(PO_IPC_WORKERS_CONTRACT),
        fs: scope.resolve(PO_FS_CONTRACT),
        moduleLoader: scope.resolve(PO_MODULE_LOADER_CONTRACT),
      },
    );
  const service = new DefaultComputerUseExtensionService(client);
  const dependencies = { client, scriptRunner, service };
  let state: ComputerUseSessionView | undefined = broker.state();
  const restrictionListeners = new Set<() => void>();
  /** While set, only this model uses the screen and the session's agent asks it. */
  let delegate: ComputerDelegate | undefined;
  const coordinator = new ComputerControl();
  const bind = (force = false) =>
    coordinator.bind(delegate ? 'fast' : 'main', isActive() ? state?.requestId : undefined, force);
  const controlListeners = new Set<() => void>();
  const controlChanged = (): void => {
    bind();
    reconcileRecording();
    for (const listener of controlListeners) listener();
  };
  let recordingGrant: { owner: ComputerDelegate; requestId: string; upgradedFrom?: string } | undefined;
  let recordingUpgrade: { owner: ComputerDelegate; cancel: AbortController } | undefined;
  let codemodeLive = false;
  let stopActivity: (() => void) | undefined;
  let modeOwner: ModeOwner | undefined;
  // Screenshots the agent asks to keep and every finished recording also land in the session's artifacts.
  const lifetime = new AbortController();
  let artifactBinding: ComputerUseArtifactBinding | undefined;
  const artifacts = createComputerUseArtifacts(
    paths,
    host.context.sessionId,
    host.context.environment ?? {},
    () => artifactBinding,
    lifetime.signal,
    invocation,
  );
  const reportRecordingNotificationFailure = (error: unknown): void => {
    logger.warn('Computer-use recording notification could not be delivered', error);
  };
  const runNotification = (program: Effect.Effect<void, Error>) => {
    return runComputer(invocation, program, lifetime.signal).catch((error) => {
      if (!lifetime.signal.aborted) reportRecordingNotificationFailure(error);
    });
  };
  const notify = (message: Parameters<typeof host.context.client.notify>[0]) =>
    computerIo(async () => host.context.client.notify(message));
  let endedRecording: 'ended' | 'error' | undefined;
  // The request id changes on every new grant. Ignore a late read from the previous one.
  const reportRecordingEnded = (requestId: string | undefined, outcome: 'ended' | 'error'): void => {
    if (!requestId || state?.requestId !== requestId || !state.access?.includes('record') || endedRecording) return;
    endedRecording = outcome;
    controlChanged();
    void runNotification(
      notify({
        body: 'Recording stopped early. Po still has access. Stop computer use to check whether a video can be saved.', // no-untranslated-surface-copy: ignore - Device-localized by localization.body below.
        localization: {
          body: {
            key: 'computerUse.notification.recordingStoppedEarly',
            fallback:
              'Recording stopped early. Po still has access. Stop computer use to check whether a video can be saved.',
          },
        },
        level: 'warning',
      }),
    );
  };
  // Called exactly once by the broker, before listeners see the grant end. A newer
  // activation cannot inherit either this write or its Fast transaction.
  const publishRecording = async (requestId: string, artifact: ComputerUseArtifactView) => {
    const take = currentTake?.successor === requestId ? currentTake : undefined;
    if (take?.status.state === 'active') take.status = { state: 'ended' };
    let saved: string | undefined;
    try {
      saved = await saveRecording(artifact);
      return saved;
    } finally {
      if (take?.status.state === 'ended') {
        take.status = saved ? { state: 'saved', artifact: saved } : { state: 'error' };
        if (!lifetime.signal.aborted && currentTake === take) controlChanged();
      }
    }
  };
  const saveRecording = async (artifact: ComputerUseArtifactView): Promise<string | undefined> => {
    const fetchRecording = desktop.fetchRecording?.bind(desktop);
    const { artifactId, sizeBytes } = artifact;
    if (artifact.status !== 'ready' || artifact.failure || !sizeBytes || sizeBytes < 1 || !fetchRecording) {
      await runNotification(
        notify({
          body: `The computer-use recording failed: ${artifact.failure?.message ?? 'no detail was reported.'}`, // no-untranslated-surface-copy: ignore - Device-localized by localization.body below.
          localization: {
            body: {
              key: 'computerUse.notification.recordingFailed',
              fallback: 'The computer-use recording failed: {error}',
              vars: {
                error: artifact.failure?.message ?? t('computerUse.notification.noDetail', 'no detail was reported.'),
              },
            },
          },
          level: 'warning',
        }),
      );
      return;
    }
    let saved: string;
    try {
      saved = await artifacts.saveRecording({
        artifactId,
        sizeBytes,
        read: (range) => fetchRecording(artifactId, range),
      });
    } catch (error) {
      if (lifetime.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      await runNotification(
        notify({
          body: `The computer-use recording was not saved to artifacts: ${message}`, // no-untranslated-surface-copy: ignore - Device-localized by localization.body below.
          localization: {
            body: {
              key: 'computerUse.notification.recordingNotSaved',
              fallback: 'The computer-use recording was not saved to artifacts: {error}',
              vars: { error: message },
            },
          },
          level: 'warning',
        }),
      );
      return;
    }
    if (lifetime.signal.aborted) return;
    // Consented trace files land beside the recording. Each is independent, and none is saved without its recording.
    const extras = [
      ...(artifact.trace ? [{ kind: 'trace' as const, file: artifact.trace }] : []),
      ...(artifact.windows ?? []).slice(0, 32).map((file) => ({ kind: 'window' as const, file })),
    ];
    const label = artifactId.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 16) || 'trace';
    for (const { kind, file } of extras)
      void runNotification(
        Effect.gen(function* () {
          const saved = yield* Effect.result(
            computerIo(() =>
              artifacts.saveTraceFile(
                kind,
                {
                  artifactId: file.artifactId,
                  sizeBytes: file.sizeBytes,
                  ...(file.sequence === undefined ? {} : { sequence: file.sequence }),
                  read: (range) => fetchRecording(file.artifactId, range),
                },
                label,
              ),
            ),
          );
          if (Result.isFailure(saved)) {
            const error = saved.failure;
            if (lifetime.signal.aborted) return;
            yield* notify({
              body: `A computer-use trace file was not saved to artifacts: ${error instanceof Error ? error.message : String(error)}`, // no-untranslated-surface-copy: ignore - Device-localized by localization.body below.
              localization: {
                body: {
                  key: 'computerUse.notification.traceNotSaved',
                  fallback: 'A computer-use trace file was not saved to artifacts: {error}',
                  vars: { error: error instanceof Error ? error.message : String(error) },
                },
              },
              level: 'warning',
            });
          }
        }),
      );
    await runNotification(
      notify({
        body: `Recording saved to this session's artifacts: ${saved}`, // no-untranslated-surface-copy: ignore - Device-localized by localization.body below.
        localization: {
          body: {
            key: 'computerUse.notification.recordingSavedToArtifacts',
            fallback: "Recording saved to this session's artifacts: {path}",
            vars: { path: saved },
          },
        },
        level: 'info',
      }),
    );
    return saved;
  };
  const modeSelected = (): boolean => (host.context.selection.state?.['mode'] ?? []).includes(COMPUTER_USE_MODE_ID);
  const publishMode = (): void => modeOwner?.publish();
  /** The person-facing word for a phase, shared by the status chip and Doctor. */
  const phaseLabel = (phase: ComputerUseSessionView['phase']): string => {
    switch (phase) {
      case 'inactive':
        return t('computerUse.phase.idle', 'idle');
      case 'awaiting_confirmation':
      case 'activating':
        return t('computerUse.phase.starting', 'starting');
      case 'active':
        return t('computerUse.phase.active', 'active');
      case 'paused_takeover':
      case 'paused_approval':
      case 'sealed':
      case 'resyncing':
        return t('computerUse.phase.paused', 'paused');
      case 'stopping':
        return t('computerUse.phase.stopping', 'stopping');
      case 'failed':
        return t('computerUse.phase.failed', 'failed');
    }
  };
  const applyState = (next: ComputerUseSessionView | undefined): void => {
    if (state?.requestId !== next?.requestId) endedRecording = undefined;
    state = next;
    publishStatus();
    publishMode();
    for (const listener of restrictionListeners) listener();
    controlChanged();
  };
  const publishStatus = () => {
    const next = state;
    const publication = modeSelected() && next?.artifact?.status;
    const recording =
      publication === 'ready'
        ? t('computerUse.ui.recordingFinished', 'Recording finished.')
        : publication === 'failed'
          ? t('computerUse.ui.recordingUnavailable', 'The recording is unavailable.')
          : undefined;
    host.context.client.setStatus(
      COMPUTER_USE_STATUS_KEY,
      next === undefined || next.phase === 'inactive'
        ? recording
        : t('computerUse.status.phase', 'Computer use: {phase}', { phase: phaseLabel(next.phase) }),
    );
  };
  const selectMode = Effect.fnUntraced(function* (enabled: boolean, wait = false) {
    const modes = (host.context.selection.state?.['mode'] ?? []).filter((mode) => mode !== COMPUTER_USE_MODE_ID);
    const change = { axis: 'state' as const, key: 'mode', values: enabled ? [...modes, COMPUTER_USE_MODE_ID] : modes };
    yield* computerIo(async () => {
      if (!wait) return host.changeSelection(change);
      let settled: Promise<{ phase: string }> | undefined;
      await host.changeSelection(change, {
        onAccepted: (admission) => {
          settled = admission.settled;
        },
      });
      if (settled && (await settled).phase !== 'complete') throw new Error('Computer use selection did not complete.');
    });
    publishMode();
  });
  const refresh = Effect.fnUntraced(function* (signal?: AbortSignal) {
    const status = yield* Effect.result(computerIo(() => client.state(signal)));
    applyState(Result.isSuccess(status) ? status.success : undefined);
  });
  const isActive = (): boolean =>
    desktop.available && desktop.enabled !== false && modeSelected() && !broker.isLive() && state?.phase === 'active';
  /** Says why access ended when that is known, so nobody has to guess that it "disconnected". */
  const notActive = (): Error =>
    new Error(state?.failure ? `${NOT_ACTIVE} It ended because: ${state.failure.message}` : NOT_ACTIVE);
  const requireActive = (): NonNullable<typeof client> => {
    if (!isActive()) throw notActive();
    return client;
  };
  const canRequest = (): boolean =>
    desktop.available && desktop.enabled !== false && desktop.claimApproved !== undefined && modeSelected();
  const waitForGrant = Effect.fnUntraced(function* (requestId: string | undefined) {
    const completion = yield* Deferred.make<Pick<ComputerUseSessionView, 'phase' | 'target' | 'expiresAt'>, Error>();
    const inspect = (next: ComputerUseSessionView) => {
      if (next.phase === 'failed')
        Deferred.doneUnsafe(
          completion,
          Effect.fail(new ComputerRefusal({ message: next.failure?.message ?? 'Computer use could not start.' })),
        );
      else if (next.requestId !== requestId || next.phase === 'stopping')
        Deferred.doneUnsafe(
          completion,
          Effect.fail(
            new ComputerRefusal({ message: next.failure?.message ?? 'Computer use was cancelled before it started.' }),
          ),
        );
      else if (next.phase === 'active')
        Deferred.doneUnsafe(
          completion,
          Effect.succeed({
            phase: next.phase,
            target: next.target,
            expiresAt: next.expiresAt,
            ...(next.execution ? { execution: next.execution } : {}),
          }),
        );
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => client.subscribeStatus?.(inspect)),
      (unsubscribe) => Effect.sync(() => unsubscribe?.()),
    );
    inspect(broker.state());
    return yield* Deferred.await(completion).pipe(
      Effect.timeoutOrElse({
        duration: 30_000,
        orElse: () =>
          Effect.fail(
            new ComputerRefusal({ message: 'Computer use did not start before the approval execution ended.' }),
          ),
      }),
    );
  });
  const live: ReturnType<typeof createLiveDesktop> = createLiveDesktop({
    sessionId: host.context.sessionId,
    scope,
    desktop,
    enabled: canRequest,
    broker: broker.live,
    async activate(lease) {
      await broker.activateLive(lease);
      lease.signal.throwIfAborted();
      // Keep the approved operation running through the receipt, including its final provenance check.
      await runComputer(invocation, Effect.scoped(waitForGrant(broker.state().requestId)), lease.signal);
    },
    warn: (message, detail) => logger.warn(message, detail),
  });
  const windowFields = { bundleId: 512, applicationName: 256, windowId: 256, windowTitle: 1024 } as const;
  const isWindow = (target: Record<string, unknown>): boolean =>
    Object.keys(target).length === 5 &&
    Number.isSafeInteger(target.processId) &&
    (target.processId as number) > 0 &&
    Object.entries(windowFields).every(([key, max]) => {
      const value = target[key];
      return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
    });
  const isDesktop = (target: Record<string, unknown>): boolean =>
    Object.keys(target).length === 1 && target.scope === 'desktop';
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const readRequest = (input: unknown) => {
    if (!canRequest()) throw new Error('Enable computer use before requesting control.');
    if (state?.phase !== 'inactive' && state?.phase !== 'failed' && !isActive())
      throw new Error('Computer use is already busy.');
    const request = record(input);
    if (
      !request ||
      Object.keys(request).some((key) => !['target', 'reason', 'access', 'keepTrace', 'execution'].includes(key))
    )
      throw new Error('Supply a target and a reason for computer use.');
    const target = record(request.target);
    if (!target || (!isDesktop(target) && !isWindow(target)))
      throw new Error('Choose a target from computer.targets().');
    if (!isDesktop(target) && !liveShareable(target))
      throw new Error('Po cannot see or control macOS security windows. Choose another target.');
    const { reason, keepTrace } = request;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 400)
      throw new Error('Give a reason for requesting computer use, up to 400 characters.');
    const wanted: unknown[] = Array.isArray(request.access) ? request.access : [];
    const access = COMPUTER_USE_ACCESS.filter((item) => wanted.includes(item));
    if (access.length === 0 || access.length !== wanted.length || !access.includes('see'))
      throw new Error("List the access you need: 'see', plus 'control' to click or type and 'record' to save a video.");
    if (
      keepTrace !== undefined &&
      (typeof keepTrace !== 'boolean' || (keepTrace && (isDesktop(target) || !access.includes('record'))))
    )
      throw new Error('Extra trace capture needs record access to one approved window.');
    const { execution } = request;
    if (
      execution !== undefined &&
      (execution !== 'background' || isDesktop(target) || access.includes('hear') || access.includes('record'))
    )
      throw new Error('Background access requires one application window without hearing or recording.');
    return {
      target,
      reason,
      access,
      keepTrace: keepTrace === true,
      ...(execution === 'background' ? { execution: 'background' as const } : {}),
    };
  };
  const targets = Effect.fnUntraced(function* (signal: AbortSignal) {
    signal.throwIfAborted();
    if (!canRequest()) throw new Error('Enable computer use before listing targets.');
    const windows = yield* computerIo(async () => desktop.targets?.(signal));
    signal.throwIfAborted();
    if (!canRequest()) throw new Error('Computer use is no longer enabled.');
    return [
      { scope: 'desktop' },
      ...(Array.isArray(windows)
        ? windows.flatMap((window: unknown) => {
            const candidate = record(window);
            return candidate && isWindow(candidate) && liveShareable(candidate) ? [{ ...candidate }] : [];
          })
        : []),
    ];
  });
  const targetInventory = (signal: AbortSignal) => runComputer(invocation, targets(signal), signal);
  /** The access in use already allows this, so asking the person again would change nothing. */
  const alreadyAllowed = ({ target, access, keepTrace, execution }: ReturnType<typeof readRequest>): boolean => {
    const current = record(state?.target);
    return (
      isActive() &&
      !keepTrace &&
      execution === state?.execution &&
      current !== undefined &&
      access.every((item) => state?.access?.includes(item)) &&
      (isDesktop(current) || Object.entries(target).every(([key, value]) => current[key] === value))
    );
  };
  const waitForEnd = Effect.fnUntraced(function* () {
    const ended = yield* Deferred.make<void>();
    const inspect = ({ phase }: ComputerUseSessionView) => {
      if (phase === 'inactive' || phase === 'failed') Deferred.doneUnsafe(ended, Effect.void);
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => client.subscribeStatus?.(inspect)),
      (unsubscribe) => Effect.sync(() => unsubscribe?.()),
    );
    inspect(broker.state());
    // Desktop must close its writer before it releases the grant. The session copy can finish later.
    yield* Deferred.await(ended).pipe(
      Effect.timeoutOrElse({
        duration: 180_000,
        orElse: () => Effect.fail(new ComputerRefusal({ message: 'The earlier computer access did not end.' })),
      }),
    );
  });
  const requestPolicy: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    applies: (input) => !alreadyAllowed(readRequest(input)),
    resolve: ([input]) => [readRequest(input)],
    describe(input) {
      const { target, reason, access, keepTrace, execution } = readRequest(input);
      const control = access.includes('control');
      const recorded = access.includes('record');
      const hears = access.includes('hear');
      const labelText = (label: string) => {
        switch (label) {
          case 'Application':
            return t('computerUse.approval.application', 'Application');
          case 'Window':
            return t('computerUse.approval.window', 'Window');
          case 'Bundle ID':
            return t('computerUse.approval.bundleId', 'Bundle ID');
          case 'Process ID':
            return t('computerUse.approval.processId', 'Process ID');
          case 'Window ID':
            return t('computerUse.approval.windowId', 'Window ID');
          case 'Reason':
            return t('computerUse.approval.reason', 'Reason');
          default:
            return label;
        }
      };
      const content: string[] = [];
      const detail = (label: string, value: string) => {
        if (value.length <= 300) return { label: labelText(label), value };
        content.push(`${label}:\n${value}`);
        return {
          label: labelText(label),
          value: t('computerUse.approval.fullValue', 'See full {label} below.', {
            label: labelText(label).toLowerCase(),
          }),
        };
      };
      // Decision fields first, then the reason; identifiers the person rarely checks go last.
      const details = isDesktop(target)
        ? [
            {
              label: t('computerUse.approval.target', 'Target'),
              value: t('computerUse.approval.wholeDesktop', 'Whole desktop'),
            },
          ]
        : [detail('Application', String(target.applicationName)), detail('Window', String(target.windowTitle))];
      const reasonDetail = detail('Reason', reason);
      const identifiers = isDesktop(target)
        ? []
        : [
            detail('Bundle ID', String(target.bundleId)),
            detail('Process ID', String(target.processId)),
            detail('Window ID', String(target.windowId)),
          ];
      const fullContent = content.join('\n\n');
      if (fullContent.length > 65_536) throw new Error('Computer-use approval content is too long.');
      return {
        source: t('computerUse.approval.source', 'Computer use'),
        title: control
          ? t('computerUse.approval.title', 'Let Po control your computer')
          : t('computerUse.approval.titleSee', 'Let Po see your computer'),
        summary:
          execution === 'background'
            ? control
              ? t(
                  'computerUse.approval.backgroundControl',
                  'Po can see and make limited changes to this window in the background while other sessions work in different apps, until you stop it.',
                )
              : t(
                  'computerUse.approval.backgroundSee',
                  'Po can see this window in the background while other sessions work in different apps, until you stop it. It cannot make changes.',
                )
            : control
              ? isDesktop(target)
                ? hears
                  ? t(
                      'computerUse.approval.desktopSummaryHears',
                      'Po can see, hear and control your whole desktop until you stop it.',
                    )
                  : t(
                      'computerUse.approval.desktopSummaryUntilStopped',
                      'Po can see and control your whole desktop until you stop it.',
                    )
                : t(
                    'computerUse.approval.windowSummaryUntilStopped',
                    'Po can see and control the selected window until you stop it.',
                  )
              : isDesktop(target)
                ? t(
                    'computerUse.approval.desktopSummarySee',
                    'Po can see your whole desktop until you stop it. It cannot click or type.',
                  )
                : t(
                    'computerUse.approval.windowSummarySee',
                    'Po can see the selected window until you stop it. It cannot click or type.',
                  ),
        details: [
          ...details,
          {
            label: t('computerUse.approval.can.label', 'Po can'),
            value:
              control && execution === 'background'
                ? t(
                    'computerUse.approval.can.background',
                    'See this window, fill empty fields, scroll and expand or collapse items. No clicks, key presses or clipboard. An app may still bring itself forward.',
                  )
                : control
                  ? t('computerUse.approval.can.control', 'See the screen, click and type')
                  : t('computerUse.approval.can.see', 'See the screen'),
          },
          ...(hears
            ? [
                {
                  label: t('computerUse.approval.hearing', 'Hearing'),
                  value: recorded
                    ? t(
                        'computerUse.approval.hearingRecorded',
                        'This Mac sends app sound as text to the fast model. The video saves app sound, Po’s voice and your microphone if allowed.',
                      )
                    : t(
                        'computerUse.approval.hearingDetail',
                        'What your apps play, but not Po. This Mac turns it into text and sends the text to the fast model. The sound is not saved.',
                      ),
                },
              ]
            : []),
          reasonDetail,
          {
            label: t('computerUse.approval.stop', 'Stop'),
            value: t(
              'computerUse.approval.stopAnyTimeOrShortcut',
              'Stop at any time in Activity, or press Cmd+Shift+Esc on the Mac.',
            ),
          },
          {
            label: t('computerUse.approval.recording', 'Recording'),
            value: !recorded
              ? t('computerUse.approval.recordingOff', 'Off. Po may still save single screenshots to this session.')
              : keepTrace
                ? t(
                    'computerUse.approval.recordingWithTrace',
                    'Screen and audio recording, action trace and window images',
                  )
                : t('computerUse.approval.recordingOn', 'Screen and audio recording on'),
          },
          ...(recorded
            ? [
                {
                  label: t('computerUse.approval.savedTo', 'Saved to'),
                  value: t('computerUse.approval.location', 'This session’s artifacts, in computer-use/.'),
                },
                {
                  label: t('computerUse.approval.whoCanOpen', 'Who can open it'),
                  value: t(
                    'computerUse.approval.access',
                    'The session’s agent and paired clients can access session artifacts.',
                  ),
                },
              ]
            : []),
          ...identifiers,
        ],
        ...(fullContent ? { content: fullContent } : {}),
      };
    },
  };
  const stopPolicy: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    conflictKey: 'computer-use-stop',
    applies() {
      if (!isActive()) throw notActive();
      return true;
    },
    describe: () => ({
      source: t('computerUse.approval.source', 'Computer use'),
      title: t('computerUse.approval.stopTitle', 'Let Po end its computer access'),
      summary: t(
        'computerUse.approval.stopSummary',
        'Po will not be able to see or control your computer until you approve a new request. Decline to keep the access.',
      ),
    }),
  };
  const requestOperations = {
    policy: requestPolicy,
    stopPolicy,
    targets: targetInventory,
    activate(input: unknown, approvalId: string | undefined, signal: AbortSignal, take?: Take, upgradedFrom?: string) {
      const program = Effect.gen(function* () {
        signal.throwIfAborted();
        const owner = delegate;
        const wanted = readRequest(input);
        const { target, access, keepTrace, execution } = wanted;
        if (alreadyAllowed(wanted))
          return {
            phase: 'active' as const,
            target: state?.target,
            expiresAt: state?.expiresAt,
            ...(execution ? { execution } : {}),
          };
        if (!approvalId) throw new ComputerRefusal({ message: 'Human approval is required before taking control.' });
        if (
          !isDesktop(target) &&
          !(yield* targets(signal)).some((candidate) =>
            Object.entries(target).every(([key, value]) => candidate[key] === value),
          )
        )
          throw new ComputerRefusal({
            message: 'The approved window is no longer available. Request approval for a current target.',
          });
        // This approval replaces the access in use, so adding a recording is one decision and not three.
        signal.throwIfAborted();
        if (take) {
          if (!originalCurrent(take)) throw new ComputerRefusal({ message: 'Recording access changed.' });
          take.replacing = true;
        }
        if (isActive()) {
          yield* computerIo(() => client.stop(signal));
          yield* waitForEnd();
          // Let the end reach every listener first, or the new access reads it as its own cancellation.
          yield* Effect.sleep(0);
        }
        signal.throwIfAborted();
        if (take) take.issuing = true;
        const { requestId } = broker.activateApproved(approvalId, target, access, keepTrace, execution);
        recordingGrant =
          owner && requestId && access.includes('record') ? { owner, requestId, upgradedFrom } : undefined;
        if (take) {
          take.issuing = false;
          take.successor = requestId;
        }
        yield* Effect.addFinalizer((exit) =>
          Effect.gen(function* () {
            if (exit._tag === 'Failure' && broker.state().requestId === requestId)
              yield* Effect.promise(() => client.stop());
          }),
        );
        return yield* waitForGrant(requestId);
      });
      return runComputer(invocation, Effect.scoped(program), AbortSignal.any([signal, lifetime.signal]));
    },
  };
  modeOwner = defineMode<undefined>({
    descriptor: {
      source: SOURCE,
      id: COMPUTER_USE_MODE_ID,
      label: 'Computer Use',
      labelKey: 'mode.computer-use.computerUse',
      description: 'Let Po control an approved window or your whole desktop until you stop it.',
      descriptionKey: 'mode.computer-use.letPoControlAnApprovedWindowOrYourWholeDesktop',
      order: 450,
      actions: [
        {
          id: 'activate',
          label: 'Activate',
          labelKey: 'mode.computer-use.activate',
          description: 'Enable computer use for this session.',
          descriptionKey: 'mode.computer-use.enableComputerUseForThisSession',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'deactivate',
          label: 'Deactivate',
          labelKey: 'mode.computer-use.deactivate',
          description: 'Stop this session computer-use run.',
          descriptionKey: 'mode.computer-use.stopThisSessionComputerUseRun',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'doctor',
          label: 'Doctor',
          labelKey: 'mode.computer-use.doctor',
          description: 'Report Desktop availability and session state.',
          descriptionKey: 'mode.computer-use.reportDesktopAvailabilityAndSessionState',
          contexts: ['headless'],
          parameters: [],
        },
      ],
    },
    state: () => {
      const mode = modeState(state, modeSelected());
      return desktop.enabled === false
        ? {
            ...mode,
            condition: 'blocked',
            detail: t('computerUse.mode.turnOnInDesktopSettings', 'Turn on computer use in Po Desktop Settings first.'),
            // Turning the mode off never needs Desktop, and Doctor explains why the mode is blocked.
            actions: mode.actions.map((action) =>
              action.id === 'deactivate' || action.id === 'doctor'
                ? action
                : {
                    ...action,
                    enabled: false,
                    disabledReason: t(
                      'computerUse.mode.turnOnInDesktopSettings',
                      'Turn on computer use in Po Desktop Settings first.',
                    ),
                  },
            ),
          }
        : mode;
    },
    async handleAction(_runtime, actionId, _argumentsValue, execution) {
      const apply = () =>
        runComputer(
          invocation,
          Effect.gen(function* () {
            execution.signal.throwIfAborted();
            if (actionId === 'activate') {
              // The mode is not registered without Desktop, so this only catches a disconnect during the call.
              if (!desktop.available)
                throw new ComputerRefusal({
                  message: t('computerUse.mode.openDesktopFirst', 'Open Po Desktop on your Mac first.'),
                });
              if (desktop.enabled === false)
                throw new ComputerRefusal({
                  message: t(
                    'computerUse.mode.turnOnInDesktopSettings',
                    'Turn on computer use in Po Desktop Settings first.',
                  ),
                });
              yield* selectMode(true);
              yield* refresh(execution.signal);
              return {
                message: t(
                  'computerUse.mode.activated',
                  'Computer use is on. Po asks for approval before it takes control.',
                ),
              };
            }
            if (actionId === 'doctor') {
              // Report only what Po can observe, first problem first. Doctor never selects the mode.
              if (!desktop.available || !client)
                return {
                  message: t(
                    'computerUse.doctor.notConnected',
                    'Po Desktop: not connected. Open Po Desktop on your Mac, then run Doctor again.',
                  ),
                };
              if (desktop.enabled === false)
                return {
                  message: t(
                    'computerUse.doctor.settingOff',
                    'Po Desktop: connected. Computer use setting: off. Turn it on in Po Desktop Settings.',
                  ),
                };
              yield* refresh(execution.signal);
              if (state === undefined)
                return {
                  message: t(
                    'computerUse.doctor.statusUnavailable',
                    'Po Desktop: connected. Computer use setting: on. Status: unavailable. Po could not read the status from Po Desktop. Try again in a moment.',
                  ),
                };
              const report = t(
                'computerUse.doctor.report',
                'Po Desktop: connected. Computer use setting: on. This session: Computer Use mode {mode}, {phase}.',
                {
                  mode: modeSelected() ? t('computerUse.doctor.modeOn', 'on') : t('computerUse.doctor.modeOff', 'off'),
                  phase: phaseLabel(state.phase),
                },
              );
              return {
                message:
                  state.phase === 'active' || state.phase === 'stopping'
                    ? report
                    : `${report} ${t(
                        'computerUse.doctor.checkPermissions',
                        'If control does not start, check Accessibility and Screen and system audio recording in Settings > permissions on the Mac.',
                      )}`,
              };
            }
            if (actionId === 'deactivate') {
              if (client && state?.phase !== undefined && state.phase !== 'inactive' && state.phase !== 'failed')
                yield* computerIo(() => client.stop(execution.signal));
              yield* selectMode(false);
              yield* refresh(execution.signal);
              return { message: t('computerUse.mode.deactivated', 'Computer use deactivated.') };
            }
            throw new ComputerRefusal({ message: `Unknown computer-use action: ${actionId}` });
          }),
          execution.signal,
        );
      if (actionId === 'activate' || actionId === 'deactivate') {
        const admission = requestModeSwitch(host, COMPUTER_USE_MODE_ID, actionId === 'activate', apply, () => {
          host.assertActive(SOURCE);
          if (actionId === 'activate' && (!desktop.available || desktop.enabled === false))
            throw new Error('Computer use is unavailable.');
        });
        if (admission) return { switchId: (await admission).id };
      }
      return apply();
    },
  }).createOwner(undefined);
  // Bind scripts once, not once per action. A held script cannot acquire a newer grant.
  // A reviewed Fast write already holds the permit across validation and dispatch.
  const controlled = (reviewed = false): typeof client => {
    const lease = bind();
    const active = () => isActive() && coordinator.current(lease) && (reviewed || !delegate);
    return {
      ...client,
      async observe(signal, options) {
        if (!active()) throw notActive();
        const observed = coordinator.capture();
        const screen = await client.observe(signal, options);
        if (!active()) throw notActive();
        if (screen.snapshotId) observed();
        return screen;
      },
      act(action, signal, stillCurrent) {
        const grant = bind();
        const writer = desktopWriter.revision;
        const valid = () =>
          active() && !signal?.aborted && writer === desktopWriter.revision && (stillCurrent?.() ?? true);
        const commit = computerIo(async () => {
          const command = valid() ? coordinator.begin(grant) : undefined;
          if (command === undefined) throw new Error('Not sent. Read the latest screen under the current grant first.');
          const before = broker.mutationRevision;
          let sent = false;
          try {
            const receipt = await client.act(action, signal, valid);
            sent = true;
            return receipt;
          } finally {
            const mutated = broker.mutationRevision !== before && broker.staleRevision !== broker.mutationRevision;
            if (!reviewed && (mutated || sent)) desktopWriter.revision++;
            coordinator.received(command, sent ? 'sent' : mutated ? 'unknown' : 'notSent');
          }
        });
        return runComputer(
          invocation,
          reviewed ? commit : desktopWriter.permit.withPermits(1)(Effect.uninterruptible(commit)),
          signal,
        );
      },
    };
  };
  // The tool bodies, shared by the direct tools and the `computer` code-mode namespace. They return errors, never throw.
  const handlers = {
    async state(
      parameters: ComputerUseObservationOptions & { saveScreenshot?: boolean },
      signal?: AbortSignal,
      options?: {
        trimForModel?: boolean;
        internal?: boolean;
        onHeard?: (heard: Pick<ComputerControlResult, 'sound' | 'soundFailed'>) => void;
      },
    ): Promise<PoHeadlessToolResult> {
      try {
        signal?.throwIfAborted();
        return await runComputer(
          invocation,
          Effect.gen(function* () {
            const { saveScreenshot, ...query } = parameters;
            const save = saveScreenshot === true;
            const requestId = state?.requestId;
            const { sound, soundFailed, ...observation } = yield* computerIo(() =>
              controlled(options?.internal).observe(signal, {
                ...query,
                includeScreenshot: save || parameters.includeScreenshot !== false,
              }),
            );
            // Sound never reaches the session's model or its history.
            options?.onHeard?.({ ...(sound ? { sound } : {}), ...(soundFailed ? { soundFailed } : {}) });
            if (observation.recordingEnded)
              reportRecordingEnded(requestId, observation.recordingFailed ? 'error' : 'ended');
            if (!save) return observationOutput(observation, options);
            if (!observation.screenshot)
              throw new ComputerRefusal({ message: 'Desktop returned no screenshot to save.' });
            const screenshotArtifact = yield* computerIo(() =>
              artifacts.saveScreenshot(observation.screenshot!.data, observation.runId, signal),
            );
            return observationOutput(
              {
                ...observation,
                ...(parameters.includeScreenshot === false ? { screenshot: undefined } : {}),
                screenshotArtifact,
              },
              options,
            );
          }),
          signal,
        );
      } catch (error) {
        return output(error instanceof Error ? error.message : String(error), true, options);
      }
    },
    async act(
      parameters: Record<string, unknown>,
      signal?: AbortSignal,
      options?: { trimForModel?: boolean; stillCurrent?: () => boolean },
    ): Promise<PoHeadlessToolResult> {
      try {
        signal?.throwIfAborted();
        return await runComputer(
          invocation,
          Effect.gen(function* () {
            const result = yield* computerIo(() =>
              controlled(!!options?.stillCurrent).act(
                parameters as unknown as ComputerUseAction,
                signal,
                options?.stillCurrent,
              ),
            );
            yield* refresh(signal);
            return output(result, false, options);
          }),
          signal,
        );
      } catch (error) {
        return output(error instanceof Error ? error.message : String(error), true, options);
      }
    },
    async run(
      parameters: {
        scriptPath: string;
        input: unknown;
      } & ComputerScriptExecutionOptions,
      signal?: AbortSignal,
      options?: { trimForModel?: boolean },
    ): Promise<PoHeadlessToolResult> {
      try {
        signal?.throwIfAborted();
        requireActive();
        if (!dependencies.scriptRunner) throw new Error('Computer script execution is unavailable.');
        return computerScriptOutput(
          await dependencies
            .scriptRunner(controlled())
            .execute(parameters.scriptPath, parameters.input, signal, parameters),
          options,
        );
      } catch (error) {
        return computerScriptFailure(error);
      }
    },
    async stop(caller?: AbortSignal): Promise<{ phase: string }> {
      const signal = caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal;
      return runComputer(
        invocation,
        Effect.gen(function* () {
          yield* computerIo(() => requireActive().stop(signal));
          yield* refresh(signal);
          return { phase: state?.phase ?? 'inactive' };
        }),
        signal,
      );
    },
  };
  // Only add recording to the current grant. Freeze its identity for approval replay, never a later target.
  const recordingRequest = (requestId: unknown) => {
    if (
      !delegate ||
      !isActive() ||
      !state?.requestId ||
      state.requestId !== requestId ||
      !state.access ||
      state.execution
    )
      throw new Error('Fast computer access changed. Check the active session.');
    return {
      target: state.target,
      reason: 'Record the current target with app sound, Po’s voice and the microphone if allowed.',
      access: state.access.includes('record') ? state.access : [...state.access, 'record'],
    };
  };
  const recordingStatus = () => {
    if (!isActive() || !state?.access?.includes('record')) return 'off';
    return endedRecording ?? 'active';
  };
  const pendingRecording = () =>
    !!delegate &&
    ((recordingUpgrade?.owner === delegate && !recordingUpgrade.cancel.signal.aborted) ||
      (currentTake?.owner === delegate &&
        currentTake.status.state === 'pending' &&
        currentTake.original === state?.requestId));
  const checkRecording = async () => {
    const current = recordingStatus();
    if (current === 'off' && pendingRecording()) return 'pending';
    if (current !== 'active') return current;
    const requestId = state!.requestId!;
    const actual = await broker.recordingStatus(requestId);
    if (actual !== 'active') reportRecordingEnded(requestId, actual);
    return recordingStatus();
  };
  const recording = {
    status: checkRecording,
    startPolicy: {
      ...requestPolicy,
      conflictKey: 'computer-use-recording',
      applies: () => recordingStatus() === 'off' && !pendingRecording(),
      resolve: () => [state?.requestId],
      describe: (id: unknown) => requestPolicy.describe(recordingRequest(id)),
    },
    finishPolicy: {
      ...stopPolicy,
      applies() {
        if (recordingStatus() === 'off') throw new Error('There is no recording to finish.');
        return true;
      },
      resolve: () => [state?.requestId],
    },
    async start(id: unknown, approvalId: string | undefined, signal: AbortSignal, take?: Take) {
      if (recordingStatus() !== 'off' || (!take && pendingRecording())) return { recording: await checkRecording() };
      if (!approvalId) throw new Error('Human approval is required before recording.');
      const input = recordingRequest(id);
      if (!delegate || !desktop.fetchRecording) throw new Error('Recording cannot be saved to this session.');
      if (recordingUpgrade) throw new Error('Recording is already starting.');
      const upgrade = new AbortController();
      recordingUpgrade = { owner: delegate, cancel: upgrade };
      try {
        await requestOperations.activate(
          input,
          approvalId,
          AbortSignal.any([signal, upgrade.signal]),
          take,
          !take && typeof id === 'string' ? id : undefined,
        );
        return { recording: recordingStatus() };
      } finally {
        recordingUpgrade = undefined;
        controlChanged();
      }
    },
    async finish(id: unknown, signal: AbortSignal) {
      recordingRequest(id);
      if (recordingStatus() === 'off') throw new Error('There is no recording to finish.');
      const receipt = broker.recordingReceipt(state!.requestId!);
      await requireActive().stop(signal);
      const artifact = await runComputer(invocation, receipt, AbortSignal.any([signal, lifetime.signal]));
      return artifact
        ? { phase: 'inactive', recording: 'saved' as const, artifact }
        : { phase: 'inactive', recording: 'error' as const };
    },
  };
  type Take = {
    readonly binding: RecordingBinding;
    readonly original: string;
    readonly owner: ComputerDelegate;
    readonly target: Record<string, unknown>;
    readonly service: PoApprovalService;
    readonly cancel: AbortController;
    status: RecordingState;
    approvalId?: string;
    replaying?: boolean;
    replacing?: boolean;
    issuing?: boolean;
    successor?: string;
  };
  let currentTake: Take | undefined;
  const takes = new WeakMap<RecordingBinding, Take>();
  const sameTarget = (take: Pick<Take, 'owner' | 'target'>) =>
    delegate === take.owner &&
    !!state?.target &&
    Object.keys(state.target).length === Object.keys(take.target).length &&
    Object.entries(take.target).every(([k, v]) => state?.target?.[k] === v) &&
    !state.execution &&
    !state.live &&
    !broker.isLive();
  const originalCurrent = (take: Take) =>
    currentTake === take &&
    sameTarget(take) &&
    state?.requestId === take.original &&
    recordingStatus() === 'off' &&
    isActive() &&
    canRequest() &&
    !!desktop.fetchRecording &&
    scope.resolve(PO_APPROVAL_CONTRACT) === take.service;
  const invalidate = (take: Take) => {
    take.status = { state: 'target-changed' };
    take.cancel.abort();
    if (take.approvalId && !take.replaying)
      return take.service.withdraw?.(take.approvalId).catch(reportRecordingNotificationFailure);
    return undefined;
  };
  const reconcileRecording = () => {
    const take = currentTake;
    if (!take) return;
    if (take.status.state === 'active') {
      if (!state || state.requestId !== take.successor || !sameTarget(take)) void invalidate(take);
      else if (endedRecording || state.phase === 'stopping') take.status = { state: endedRecording ?? 'ended' };
      else if (recordingStatus() !== 'active') take.status = { state: 'error' };
    } else if (take.status.state === 'pending' || take.status.state === 'off') {
      if (
        take.replacing &&
        delegate === take.owner &&
        canRequest() &&
        !broker.isLive() &&
        scope.resolve(PO_APPROVAL_CONTRACT) === take.service
      ) {
        if (
          !state?.requestId ||
          (sameTarget(take) &&
            (take.issuing || state.requestId === take.original || state.requestId === take.successor))
        )
          return;
      }
      if (!originalCurrent(take)) void invalidate(take);
    }
  };
  const settleRecording = async (service: PoApprovalService) => {
    const take = currentTake;
    if (!take?.approvalId || take.service !== service || !service.decisionStatus) return;
    const decision = await service.decisionStatus(take.approvalId).catch(() => undefined);
    if (
      !decision ||
      take.replaying ||
      take.status.state !== 'pending' ||
      ['pending', 'approved', 'running'].includes(decision.state)
    )
      return;
    take.status = { state: decision.state === 'denied' ? 'denied' : 'error' };
    controlChanged();
  };
  const fastRecording: ComputerRecordingCapability = {
    current() {
      if (!delegate || lifetime.signal.aborted) return { state: 'off' };
      // The old grant ends before the approved successor is issued. During this
      // interval only the original delegate can see the pending upgrade.
      if (pendingRecording() && recordingStatus() === 'off') return { state: 'pending' };
      if (
        recordingGrant?.owner !== delegate ||
        !state?.target ||
        recordingGrant.requestId !== state.requestId ||
        state.execution ||
        state.live
      )
        return { state: 'off' };
      return { state: recordingStatus() };
    },
    followUpgrade() {
      const original = state?.requestId;
      const owner = delegate;
      if (
        !original ||
        !owner ||
        !isActive() ||
        !state?.target ||
        state.execution ||
        state.live ||
        broker.isLive() ||
        recordingStatus() !== 'off' ||
        pendingRecording() ||
        lifetime.signal.aborted
      )
        return;
      const target = { ...state.target };
      return () => {
        if (lifetime.signal.aborted || owner !== delegate) return { state: 'target-changed' };
        if (state?.requestId === original) return { state: 'off' };
        if (
          !recordingGrant ||
          recordingGrant.upgradedFrom !== original ||
          recordingGrant.owner !== owner ||
          recordingGrant.requestId !== state?.requestId ||
          !sameTarget({ owner, target })
        )
          return { state: 'target-changed' };
        return { state: recordingStatus() };
      };
    },
    eligibility() {
      const service = scope.resolve(PO_APPROVAL_CONTRACT);
      if (
        !delegate ||
        !state?.requestId ||
        !state.target ||
        state.execution ||
        state.live ||
        !service ||
        !desktop.fetchRecording ||
        !isActive() ||
        recordingStatus() !== 'off' ||
        recordingUpgrade ||
        currentTake?.status.state === 'pending'
      )
        return;
      try {
        readRequest(recordingRequest(state.requestId));
      } catch {
        return;
      }
      if (currentTake && originalCurrent(currentTake) && currentTake.status.state !== 'target-changed')
        return currentTake.status.state === 'off' ? { binding: currentTake.binding } : undefined;
      const binding = Object.freeze({ id: crypto.randomUUID() });
      currentTake = {
        binding,
        original: state.requestId,
        owner: delegate,
        target: Object.freeze({ ...state.target }),
        service,
        status: { state: 'off' },
        cancel: new AbortController(),
      };
      takes.set(binding, currentTake);
      return { binding };
    },
    status(binding) {
      const status = takes.get(binding)?.status;
      if (lifetime.signal.aborted && (status?.state === 'ended' || status?.state === 'active'))
        return { state: 'error' };
      return { ...(status ?? { state: 'target-changed' as const }) };
    },
    async request(binding, caller) {
      caller.throwIfAborted();
      const take = takes.get(binding);
      if (!take || take.status.state !== 'off' || !originalCurrent(take) || recordingUpgrade)
        throw new Error('Recording offer is no longer available.');
      take.status = { state: 'pending' };
      controlChanged();
      const signal = AbortSignal.any([caller, lifetime.signal, take.cancel.signal]);
      const input = Object.freeze({ requestId: take.original });
      try {
        const result = await gateApproval({
          policy: {
            ...recording.startPolicy,
            // This is the pending transaction itself, not a second request from Main.
            applies: () => originalCurrent(take),
            resolve: () => [input],
            describe: () => recording.startPolicy.describe(take.original),
          },
          sessionId: host.context.sessionId,
          service: take.service,
          operation: { kind: 'tool', name: RECORDING_TOOL },
          toolCallId: binding.id,
          input,
          arguments: input,
          signal,
          caller: 'main',
        });
        if (result.ok || !result.pending) throw new Error('Recording approval unavailable.');
        take.approvalId = result.approvalId;
        if (signal.aborted || !originalCurrent(take)) await invalidate(take);
        else {
          signal.addEventListener(
            'abort',
            () => {
              if (take.status.state !== 'pending') return;
              void invalidate(take);
              controlChanged();
            },
            { once: true },
          );
          void settleRecording(take.service);
        }
      } catch {
        if (take.status.state === 'pending') take.status = { state: 'error' };
      }
      controlChanged();
      return { transactionId: binding.id, status: fastRecording.status(binding) };
    },
  };
  const controlResult = (result: PoHeadlessToolResult): ComputerControlResult => {
    const image = result.content.find((part) => part.type === 'image');
    const seen = result.isError ? undefined : (result.details as Partial<ComputerUseObservation> | undefined);
    return {
      text: result.content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
      ...(seen?.snapshotId && seen.elements
        ? {
            screen: {
              runId: seen.runId,
              targetGeneration: seen.targetGeneration,
              bundleId: seen.bundleId,
              windowTitle: seen.windowTitle,
              snapshotId: seen.snapshotId,
              elements: seen.elements,
              ...(seen.openApps ? { openApps: seen.openApps } : {}),
              truncated: seen.truncated === true,
            },
          }
        : {}),
      ...(image?.type === 'image' ? { image: { data: image.data, mimeType: image.mimeType } } : {}),
      ...(result.isError ? { failed: true as const } : {}),
    };
  };
  const observations = new WeakMap<
    ComputerControlScreen,
    {
      initial: ComputerControlScreen;
      query: ComputerUseObservationOptions;
      revision: number;
      writerRevision: number;
      grant: ReturnType<typeof bind>;
    }
  >();
  const control: ComputerControlService = {
    recording: fastRecording,
    status() {
      if (!desktop.available || desktop.enabled === false) return { phase: 'unavailable', control: false };
      const control = isActive() && state?.access?.includes('control') === true;
      if (isActive()) return { phase: 'on', control, hears: state?.access?.includes('hear') === true };
      const asking =
        recordingUpgrade !== undefined || state?.phase === 'awaiting_confirmation' || state?.phase === 'activating';
      return { phase: asking ? 'asking' : 'off', control: false };
    },
    subscribe(listener) {
      controlListeners.add(listener);
      return () => {
        controlListeners.delete(listener);
      };
    },
    async grantFast(channel, caller) {
      if (channel !== 'web' && channel !== 'phone') throw new Error('Interactive owner consent is required.');
      const signal = AbortSignal.any([caller, lifetime.signal]);
      const ready = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const before = state?.requestId;
      const waitForSelection = async () => {
        await host.awaitDispatchReady?.({ signal: ready });
        ready.throwIfAborted();
        host.assertActive();
        if (before !== state?.requestId || control.status().phase !== 'off' || broker.isLive())
          throw new Error('Computer access changed during setup. Check the active request.');
      };
      await waitForSelection();
      if (!modeSelected()) {
        await runComputer(invocation, selectMode(true, true), ready);
        await waitForSelection();
      }
      signal.throwIfAborted();
      if (!canRequest()) throw new Error('Computer use is no longer available for this selection.');
      const requestId = broker.activateFast(channel);
      const revoke = async () => {
        if (broker.state().requestId === requestId) await client.stop();
      };
      try {
        await runComputer(invocation, Effect.scoped(waitForGrant(requestId)), signal);
        signal.throwIfAborted();
        return { requestId, revoke };
      } catch (error) {
        await revoke();
        throw error;
      }
    },
    async observe(query, signal) {
      let heard: Pick<ComputerControlResult, 'sound' | 'soundFailed'> = {};
      const writerRevision = desktopWriter.revision;
      const revision = broker.mutationRevision;
      const grant = bind();
      const original = { ...query };
      const result = await handlers.state(original, signal, {
        internal: true,
        onHeard: (value) => {
          heard = value;
        },
      });
      const response = controlResult(result);
      if (response.screen)
        observations.set(response.screen, {
          initial: structuredClone(response.screen),
          query: original,
          writerRevision,
          revision,
          grant,
        });
      return { ...response, ...heard };
    },
    review(screen, intent, run, onChange, reserveRead) {
      const observed = observations.get(screen);
      if (!observed) throw new Error('Use a fresh observation from this computer session.');
      observations.delete(screen);
      const signal = AbortSignal.any([run, lifetime.signal]);
      const { initial, query, grant, revision } = observed;
      const { hear: _hear, ...filter } = query;
      return reviewScreen({
        operations: coordinator.operations,
        reserveRead,
        invocation,
        logger,
        writerRevision: observed.writerRevision,
        initial,
        intent,
        signal,
        actor: host.context.sessionId,
        nativeValueCheck: state?.execution === 'background',
        active: () => isActive() && control.status().control && coordinator.current(grant),
        revision,
        readRevision: () => broker.mutationRevision,
        staleRevision: () => broker.staleRevision,
        onChange,
        // Reuse a checked AX observation once, under the original grant and exact query.
        // No old picture, audio, re-resolved authority or untrusted replacement elements.
        retain: (frame, atRevision) => {
          observations.set(frame, {
            initial: structuredClone(frame),
            query: filter,
            revision: atRevision,
            writerRevision: desktopWriter.revision,
            grant,
          });
        },
        read: async () =>
          controlResult(await handlers.state({ ...filter, includeScreenshot: false }, signal, { internal: true }))
            .screen,
        dispatch: async (action, stillCurrent) => controlResult(await handlers.act(action, signal, { stillCurrent })),
      });
    },
    act: async (action, signal) => controlResult(await handlers.act({ ...action }, signal)),
    reserve(next) {
      delegate = next;
      bind(true);
      controlChanged();
      for (const listener of restrictionListeners) listener();
      return () => {
        if (delegate !== next) return;
        recordingGrant = undefined;
        delegate = undefined;
        bind(true);
        controlChanged();
        for (const listener of restrictionListeners) listener();
      };
    },
    async stop() {
      recordingUpgrade?.cancel.abort();
      const withdrawing = currentTake?.status.state === 'pending' ? invalidate(currentTake) : undefined;
      const original = state?.requestId;
      controlChanged();
      await withdrawing;
      if (isActive() && state?.requestId === original) await client.stop();
      controlChanged();
    },
  };
  const unsubscribeState = client.subscribeStatus?.(applyState);
  let artifactFs: ComputerUseArtifactBinding['fs'] | undefined;
  let artifactStorage: ComputerUseArtifactBinding['storage'] | undefined;
  let artifactController: AbortController | undefined;
  const refreshArtifacts = () => {
    const previous = artifactController;
    artifactBinding = undefined;
    artifactController = undefined;
    if (artifactFs && artifactStorage) {
      artifactController = new AbortController();
      artifactBinding = { fs: artifactFs, storage: artifactStorage, signal: artifactController.signal };
    }
    previous?.abort();
  };
  const stops: (() => void)[] = [
    desktop.subscribe(live.refresh),
    desktop.subscribe(controlChanged),
    host.subscribeSelection(controlChanged),
    scope.follow(PO_APPROVAL_CONTRACT, (service) => {
      const unsubscribe = service.onChanged?.(() => void settleRecording(service));
      return () => {
        unsubscribe?.();
        if (currentTake?.service === service && currentTake.status.state === 'pending') {
          void invalidate(currentTake);
          for (const listener of controlListeners) listener();
        }
      };
    }),
    host.subscribeSelection(live.refresh),
    scope.follow(COMPUTER_USE_PROFILE_RUNTIME_CONTRACT, (profile) => {
      profileRuntime = profile;
      return () => {
        if (profileRuntime === profile) profileRuntime = undefined;
      };
    }),
    scope.follow(PO_FS_CONTRACT, (fs) => {
      artifactFs = fs;
      refreshArtifacts();
      return () => {
        if (artifactFs !== fs) return;
        artifactFs = undefined;
        refreshArtifacts();
      };
    }),
    scope.follow(COMPUTER_USE_ARTIFACTS_CONTRACT, (storage) => {
      artifactStorage = storage;
      refreshArtifacts();
      return () => {
        if (artifactStorage !== storage) return;
        artifactStorage = undefined;
        refreshArtifacts();
      };
    }),
    scope.follow(PO_MODE_CATALOG_CONTRACT, (catalog) => {
      // The mode lives in its own scope so losing the Desktop binding withdraws it before the session ends.
      const withdraw = registerServerModes(host, catalog, [modeOwner!], SOURCE);
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        withdraw();
      };
      const unsubscribeDesktop = desktop.subscribe(() => {
        if (!desktop.available) close();
      });
      return () => {
        unsubscribeDesktop();
        close();
      };
    }),
    scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      // The namespace covers every direct tool, so the model gets one surface. MCP hosts keep the tools.
      const restriction = host.registerToolRestriction({
        excludedTools: [...COMPUTER_USE_TOOL_NAMES, ...COMPUTER_USE_REQUEST_TOOL_NAMES],
        reason: 'superseded',
        localOnly: true,
        when: PO_COMPUTER_USE_WHEN,
      });
      let registration: PoCodemodeRegistration | undefined;
      let namespaceLifetime: AbortController | undefined;
      let activeGrant = false;
      let registeredFor: ComputerDelegate | undefined;
      const revoke = (): void => {
        namespaceLifetime?.abort(notActive());
        namespaceLifetime = undefined;
        registration?.dispose();
        registration = undefined;
        codemodeLive = false;
      };
      const sync = (): void => {
        const active = isActive();
        const ready = canRequest();
        if (registration && (!ready || active !== activeGrant || delegate !== registeredFor)) revoke();
        if (ready && !registration) {
          namespaceLifetime = new AbortController();
          registeredFor = delegate;
          registration = codemode.register(SOURCE, {
            ...(delegate
              ? createDelegatedComputerNamespace({
                  sessionId: host.context.sessionId,
                  delegate,
                  recording,
                  lifetime: namespaceLifetime.signal,
                })
              : createComputerNamespace({
                  sessionId: host.context.sessionId,
                  request: requestOperations,
                  operations: active ? handlers : undefined,
                  isActive,
                  lifetime: namespaceLifetime.signal,
                })),
            when: PO_COMPUTER_USE_WHEN,
          });
          activeGrant = active;
          codemodeLive = true;
        }
      };
      restrictionListeners.add(sync);
      const unsubscribeDesktop = desktop.subscribe(sync);
      // Turning computer-use off aborts in-flight desktop actions and resets codemodeLive, not just hides the namespace.
      const unsubscribeSelection = host.subscribeSelection(sync);
      sync();
      return () => {
        unsubscribeSelection();
        unsubscribeDesktop();
        restrictionListeners.delete(sync);
        revoke();
        restriction.dispose();
      };
    }),
  ];
  return {
    live: live.service,
    control,
    api: [{ basePath: API_BASE_PATH, start: () => broker }],
    toolRestrictions: [
      {
        source: SOURCE,
        restrict: () => ({
          excludedTools: [
            ...(isActive() && !delegate ? [] : COMPUTER_USE_TOOL_NAMES),
            ...(canRequest() ? [] : COMPUTER_USE_REQUEST_TOOL_NAMES),
          ],
        }),
        subscribe: (listener) => {
          // A screen read wakes the broker but must not replace an unchanged tool restriction mid-prompt.
          let direct = isActive() && !delegate;
          let request = canRequest();
          const changed = () => {
            const nextDirect = isActive() && !delegate;
            const nextRequest = canRequest();
            if (nextDirect === direct && nextRequest === request) return;
            direct = nextDirect;
            request = nextRequest;
            listener();
          };
          restrictionListeners.add(changed);
          return () => {
            restrictionListeners.delete(changed);
          };
        },
      },
    ],
    activities: [
      {
        when: {
          state: { mode: COMPUTER_USE_MODE_ID },
          attribution: { kind: 'mode', name: COMPUTER_USE_MODE_ID },
        },
        name: SOURCE,
        async start() {
          await runComputer(invocation, refresh());
          stopActivity = () => {
            void client.stop();
          };
          return () => {
            stopActivity?.();
            stopActivity = undefined;
          };
        },
      },
    ],
    tools: [
      {
        when: { state: { mode: COMPUTER_USE_MODE_ID } },
        name: LIVE_TOOL,
        effect: 'session',
        label: 'Request Live Desktop',
        description:
          'Reserved for the voice screen switch. Do not call it. To see or control the computer, use computer_request.',
        parameters: LiveProposalSchema,
        mainAgentOnly: true,
        // The switch submits through live.policy, then runs this once approved. Any other caller stops here.
        approval: {
          ...live.policy,
          resolve: () => {
            throw new Error('Only the voice screen switch can use this. Use computer_request instead');
          },
        },
        async execute(_id, parameters, signal, _update, execution) {
          signal?.throwIfAborted();
          if (execution?.sessionId !== host.context.sessionId)
            throw new Error('Live Desktop belongs to another session.');
          await live.execute(parameters, execution.approvedCall?.approvalId, signal ?? lifetime.signal);
          return output({ phase: 'active' }, false, { trimForModel: forModel(execution) });
        },
      },
      {
        when: { state: { mode: COMPUTER_USE_MODE_ID } },
        name: RECORDING_TOOL,
        effect: 'session',
        label: 'Request Fast Recording',
        description: 'Reserved for approved Fast recording requests. Do not call directly.',
        parameters: {
          type: 'object',
          properties: { requestId: { type: 'string' } },
          required: ['requestId'],
          additionalProperties: false,
        },
        mainAgentOnly: true,
        approval: {
          ...recording.startPolicy,
          applies: () => recordingStatus() === 'off',
          resolve: () => {
            throw new Error('Only Fast can request this recording.');
          },
        },
        async execute(_id, parameters, signal, _update, execution) {
          signal?.throwIfAborted();
          const take = currentTake;
          const approvalId = execution?.approvedCall?.approvalId;
          if (
            execution?.sessionId !== host.context.sessionId ||
            !approvalId ||
            !take ||
            take.approvalId !== approvalId ||
            take.replaying ||
            take.status.state !== 'pending' ||
            record(parameters)?.requestId !== take.original ||
            !originalCurrent(take)
          )
            throw new Error('Recording approval is not current.');
          take.replaying = true;
          try {
            const result = await recording.start(
              take.original,
              approvalId,
              AbortSignal.any([signal ?? lifetime.signal, take.cancel.signal]),
              take,
            );
            if (
              !take.successor ||
              state?.requestId !== take.successor ||
              !sameTarget(take) ||
              result.recording === 'off' ||
              take.cancel.signal.aborted
            )
              throw new Error('Recording activation changed.');
            take.status = {
              state: result.recording === 'active' ? 'active' : result.recording === 'ended' ? 'ended' : 'error',
            };
            return output(result);
          } finally {
            if (fastRecording.status(take.binding).state === 'pending') take.status = { state: 'error' };
            controlChanged();
          }
        },
      },
      {
        when: { state: { mode: COMPUTER_USE_MODE_ID } },
        name: 'computer_targets',
        effect: 'read',
        label: 'Computer Use Targets',
        description: 'List targets for an approval request, without reading any screen contents.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        mainAgentOnly: true,
        async execute(_id, _parameters, signal, _update, execution) {
          signal?.throwIfAborted();
          return output(await targetInventory(signal ?? lifetime.signal), false, {
            trimForModel: forModel(execution),
          });
        },
      },
      {
        when: { state: { mode: COMPUTER_USE_MODE_ID } },
        name: 'computer_request',
        effect: 'session',
        label: 'Request Computer Use',
        description:
          'Ask to see, control or record one window or the whole desktop. Request only what the task needs. Requires human approval before any access.',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'object', description: 'The exact target returned by computer_targets.' },
            reason: { type: 'string', minLength: 1, maxLength: 400 },
            access: {
              type: 'array',
              items: { type: 'string', enum: COMPUTER_USE_ACCESS.filter((item) => item !== 'hear') },
              minItems: 1,
              maxItems: 3,
              uniqueItems: true,
              description:
                'see is always needed. Add control only to click or type. Add record only when the person wants a video.',
            },
            execution: {
              type: 'string',
              enum: ['background'],
              description:
                'Prefer background for one window without recording. Limited actions only, no focus or foreground fallback. Omit for exclusive control with separate approval.',
            },
            keepTrace: { type: 'boolean' },
          },
          required: ['target', 'reason', 'access'],
          additionalProperties: false,
        },
        mainAgentOnly: true,
        approval: requestPolicy,
        async execute(_id, parameters, signal, _update, execution) {
          signal?.throwIfAborted();
          if (execution?.sessionId !== host.context.sessionId)
            throw new Error('Computer use belongs to another session.');
          return output(
            await requestOperations.activate(parameters, execution.approvedCall?.approvalId, signal ?? lifetime.signal),
            false,
            { trimForModel: forModel(execution) },
          );
        },
      },
      {
        when: {
          state: { mode: COMPUTER_USE_MODE_ID },
          attribution: { kind: 'mode', name: COMPUTER_USE_MODE_ID },
        },
        name: 'computer_state',
        effect: 'read',
        label: 'Computer State',
        description:
          'Observe the authorized application window or whole desktop and return semantic accessibility state. root narrows to one subtree (an element ref, or dock, menubar or a window root on the desktop); label and role filter; offset and limit page through matches (pass nextOffset back). With full desktop control an unfiltered list, also of one window, leaves out content scrolled out of view: use label, role or an element inside the window as root to find it. saveScreenshot:true also keeps the screenshot in session artifacts and returns its path.',
        parameters: {
          type: 'object',
          properties: {
            includeScreenshot: { type: 'boolean' },
            saveScreenshot: { type: 'boolean' },
            root: { type: 'string', minLength: 1, maxLength: 256 },
            label: { type: 'string', minLength: 1, maxLength: 256 },
            role: { type: 'string', minLength: 1, maxLength: 256 },
            skeleton: { type: 'boolean' },
            offset: { type: 'integer', minimum: 0, maximum: 2000 },
            limit: { type: 'integer', minimum: 1, maximum: 500 },
          },
          additionalProperties: false,
        },
        executionMode: 'serial',
        execute: (_toolCallId, parameters, signal, _update, execution) =>
          handlers.state(
            parameters as ComputerUseObservationOptions & {
              saveScreenshot?: boolean;
            },
            signal,
            { trimForModel: forModel(execution) },
          ),
      },
      {
        when: {
          state: { mode: COMPUTER_USE_MODE_ID },
          attribution: { kind: 'mode', name: COMPUTER_USE_MODE_ID },
        },
        name: 'computer_action',
        effect: 'write',
        label: 'Computer Action',
        description:
          'Perform one constrained semantic action in the authorized application window or desktop. key_press sends Enter, Tab or Escape once to a freshly observed focused text input advertising key_press under exclusive control. Optional text must exactly match the current value and is never typed. Never retry an uncertain result. set_value accepts {{ env.NAME }} and {{ secrets.NAME }} references resolved privately. Secrets require an approved single-window app and seal observations. For a supported desktop window, use enter_fullscreen or exit_fullscreen and check its fullscreen state. perform runs one of the element nativeActions. launch opens an installed app by bundle id or name on a whole-desktop grant and needs only app.',
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: [
                'press',
                'focus',
                'set_value',
                'scroll',
                'perform',
                'launch',
                'expand',
                'collapse',
                'toggle',
                'check',
                'uncheck',
                'select',
                'scroll_to',
                'enter_fullscreen',
                'exit_fullscreen',
                'type',
                'key_press',
              ],
            },
            text: { type: 'string' },
            key: { type: 'string', enum: ['Enter', 'Tab', 'Escape'] },
            snapshotId: { type: 'string', minLength: 1 },
            elementRef: { type: 'string', minLength: 1 },
            value: { type: 'string' },
            direction: {
              type: 'string',
              enum: ['up', 'down', 'left', 'right'],
            },
            amount: {
              anyOf: [
                { type: 'string', enum: ['line', 'page'] },
                { type: 'integer', minimum: 1, maximum: 100 },
              ],
            },
            action: { type: 'string', pattern: '^AX[A-Za-z]{1,62}$' },
            app: { type: 'string', minLength: 1, maxLength: 256 },
          },
          required: ['kind'],
          additionalProperties: false,
        },
        executionMode: 'serial',
        execute: (_toolCallId, parameters, signal, _update, execution) =>
          handlers.act(parameters as Record<string, unknown>, signal, { trimForModel: forModel(execution) }),
      },
      {
        when: {
          state: { mode: COMPUTER_USE_MODE_ID },
          attribution: { kind: 'mode', name: COMPUTER_USE_MODE_ID },
        },
        name: 'computer_exec',
        effect: 'write',
        label: 'Computer Script',
        description:
          'Run a reusable function with only the authorized program API. Relative helpers are supported. Full Node requires trusted:true and an explicitly allowlisted path.',
        parameters: {
          type: 'object',
          properties: {
            scriptPath: { type: 'string', minLength: 1 },
            input: {},
            trusted: { type: 'boolean' },
            includeScreenshot: { type: 'boolean' },
          },
          required: ['scriptPath', 'input'],
          additionalProperties: false,
        },
        executionMode: 'serial',
        execute: (_toolCallId, parameters, signal, _update, execution) =>
          handlers.run(
            parameters as {
              scriptPath: string;
              input: unknown;
            } & ComputerScriptExecutionOptions,
            signal,
            { trimForModel: forModel(execution) },
          ),
      },
    ],
    commands: [
      {
        name: COMMAND_NAME,
        description: COMMAND_DESCRIPTION,
        async execute(args, execution) {
          const apply = () =>
            runComputer(
              invocation,
              Effect.gen(function* () {
                const result = yield* computerIo(() => dependencies.service.execute());
                yield* computerIo(async () =>
                  execution.client.notify({
                    body: result.message,
                    level: result.level,
                  }),
                );
                if (
                  args.trim() === 'deactivate' &&
                  client &&
                  state?.phase !== 'inactive' &&
                  state?.phase !== 'failed'
                ) {
                  yield* computerIo(() => client.stop());
                  yield* computerIo(() =>
                    host.changeSelection({
                      axis: 'state',
                      key: 'mode',
                      values: (execution.selection.state?.['mode'] ?? []).filter(
                        (mode) => mode !== COMPUTER_USE_MODE_ID,
                      ),
                    }),
                  );
                  yield* refresh();
                }
              }),
            );
          if (args.trim() === 'deactivate' && client && state?.phase !== 'inactive' && state?.phase !== 'failed') {
            const admission = requestModeSwitch(host, COMPUTER_USE_MODE_ID, false, apply);
            if (admission) {
              await admission;
              return;
            }
          }
          return apply();
        },
      },
    ],
    hooks: [
      {
        when: {
          state: { mode: COMPUTER_USE_MODE_ID },
          attribution: { kind: 'mode', name: COMPUTER_USE_MODE_ID },
        },
        event: 'before_agent_start',
        handle(event) {
          if (!canRequest()) return undefined;
          const prompt = typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
          return {
            systemPrompt: `${prompt}\n\n${
              delegate
                ? DELEGATED_GUIDANCE
                : isActive()
                  ? codemodeLive
                    ? COMPUTER_USE_CODEMODE_GUIDANCE
                    : GUIDANCE
                  : `Computer use mode is on. If the task requires it, use ${codemodeLive ? 'computer.targets() then computer.request() in exec' : 'computer_targets then computer_request'} to ask for the narrowest grant: see to look, control only to click or type, record only when the person wants a video. Prefer execution: 'background' for one window without recording. It allows limited actions only. Never switch to exclusive control or the whole desktop without asking the person. Po's own window is a normal target. Wait for the approval outcome before acting.`
            }`.trim(),
          };
        },
      },
      {
        when: {
          state: { mode: COMPUTER_USE_MODE_ID },
          attribution: { kind: 'mode', name: COMPUTER_USE_MODE_ID },
        },
        event: 'session_shutdown',
        handle: async () => {
          if (state && state.phase !== 'inactive' && state.phase !== 'failed' && !broker.isLive()) await client.stop();
          await runComputer(invocation, broker.drainRecordings(), lifetime.signal);
        },
      },
    ],
    async onDispose() {
      lifetime.abort();
      await runCleanups(
        [
          () => {
            for (const stop of stops.splice(0).toReversed()) stop();
          },
          () => {
            const stop = stopActivity;
            stopActivity = undefined;
            stop?.();
          },
          () => unsubscribeState?.(),
          () => live.dispose(),
          () => broker.close(),
          () => restrictionListeners.clear(),
          () => host.context.client.setStatus(COMPUTER_USE_STATUS_KEY, undefined),
        ],
        'Computer-use cleanup failed.',
      );
    },
  };
}
