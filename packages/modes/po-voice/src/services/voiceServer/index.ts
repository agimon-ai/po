import { PO_CONFIG_CONTRACT, resolveVoiceConfig, type PoConfig, type VoiceMode } from '@agimon-ai/po-config';
import {
  type BackgroundWorkProviderHandle,
  PO_BACKGROUND_WORK_CONTRACT,
  PO_LIVE_CALL_WORK_PROVIDER,
} from '@agimon-ai/po-core/backgroundWork';
import {
  encodePoClientMetadata,
  poClientMetadataFrom,
  PO_CLIENT_METADATA_HEADER,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import { PO_CODEMODE_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHook, PoHeadlessHostService, PoVoicePromptRequest } from '@agimon-ai/po-core/headless';
import type { PoDirectEventBus, PoHubMediaRegistration, PoSessionVoicePresence } from '@agimon-ai/po-core/hubChannel';
import { COMPUTER_CONTROL_CONTRACT, LIVE_ACTIVATION_CONTEXT_CONTRACT } from '@agimon-ai/po-core/liveDesktop';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import type { PoApi, PoApiContext, PoPeerAgentRegistry } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import {
  defineServerMethod,
  EMPTY_PACKAGE_RESOURCE,
  type HostMediaReleaseStore,
  type PoPackageResource,
  type PoServerMethod,
  type PoServerScopeService,
  type PoWorkerThreadsService,
} from '@agimon-ai/po-core/serverPlugin';
import { forModel, trimToolText, type ToolOutputContext } from '@agimon-ai/po-core/toolOutput';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import { defineMode, requestModeSwitch, type ModeOwner } from '@agimon-ai/po-mode';
import * as network from '@agimon-ai/po-network';
import { createNarrationRequest } from '@agimon-ai/po-session/narration';
import { Context, Deferred, Effect, Exit, type Path, Queue, type Scope } from 'effect';
import type { Static } from 'typebox';
import { Check } from 'typebox/value';

import { BESIDE_FAST_GUIDANCE, VOICE_API_BASE_PATH, VOICE_CONTEXT_MESSAGE_TYPE } from '../../constants/voice';
import { VOICE_TOOL_ERROR_CODE } from '../../constants/voiceTools';
import { ManualTranscriptionError } from '../../dataTypes/ManualTranscriptionError';
import {
  rethrowVoiceCause,
  type VoiceBoundaryFailure,
  voiceBoundaryFailure,
} from '../../dataTypes/voiceBoundaryFailure';
import { VoiceControlError } from '../../dataTypes/voiceServiceErrors';
import { VOICE_LIVE_CONTRACT, type VoiceSpeech } from '../../schemas/contracts';
import {
  fastSwitchMethod,
  narrationInput,
  voiceControlCapabilities,
  voiceControlMethod,
  voiceControlV2Method,
  voiceStatusInput,
  voiceTransferInput,
} from '../../schemas/voiceControl';
import {
  VoiceToolDescribeInputSchema,
  VoiceToolUseInputSchema,
  type VoiceToolDescribeInput,
  type VoiceToolErrorCode,
  type VoiceToolUseInput,
} from '../../schemas/voiceTools';
import { ClientTtsAdapter } from '../../services/clientMedia';
import { SystemClock } from '../../services/clock';
import { VOICE_CORRECTION_PROMPT, VoiceCommandCorrector } from '../../services/commandCorrection';
import { VoiceTurnFallbackNarrator } from '../../services/fallbackNarration';
import { workspaceLabelFromPath } from '../../services/liveSessionContext';
import type { NarrationPlaybackOutcome } from '../../services/narration';
import { SessionVoiceOwnership, SessionVoiceOwnershipBridge } from '../../services/sessionVoiceOwnership';
import { VOICE_ADMISSION_PROMPT, VoiceTranscriptAdjudicator } from '../../services/transcriptAdmission';
import { createPoVoiceToolsService } from '../../services/voiceTools';
import {
  VoiceWorkerAutoCaptureController,
  type VoiceWorkerAutoCaptureTelemetrySink,
} from '../../services/voiceWorkerAutoCaptureController';
import { VoiceWorkerSessionController } from '../../services/voiceWorkerSessionController';
import type { AutoCaptureUi, VoiceUi } from '../../types';
import type { IManualTranscriptionService } from '../../types/manualTranscription';
import { resolveVoiceDevice, type VoiceDeviceSelection } from '../../types/voiceOwnership';
import { recordVoiceEvent, recordVoiceStage } from '../autonomousVoiceTelemetry';
import { parseVoiceMediaRegistration, voiceMediaRegistration, type VoiceMediaBroker } from '../clientMediaApi';
import { FAST_STATUS_KEY, FastComputerUse, type MainWake } from '../fastComputerUse';
import { Mouth } from '../fastComputerUse/mouth';
import { wakeText } from '../fastComputerUse/wakeQueue';
import type { GlobalLiveControl, GlobalLiveStatus } from '../globalLiveCompanion/type';
import type { VoiceInfrastructureRuntime } from '../infrastructure';
import { LiveAgentSession, speechMilliseconds, type LiveAdmission } from '../liveAgentSession';
import { VoiceHistory } from '../liveAgentSession/checkpoint';
import { createLiveSessionRouter } from '../liveSessionRouter';
import { LiveVoiceController } from '../liveVoiceController';
import { decodeAudioBase64 } from '../voiceBytes/sync';
import { voiceDeliveryRequestId } from '../voiceDelivery';
import type { VoiceLogger } from '../voiceLogger';
import { VoiceDictationDelivery } from '../voiceMediaHubChannel/dictation';
import { VoiceModeController } from '../voiceModeController';
import { resolveVoiceModel } from '../voiceModel';
import { createVoiceNamespace } from '../voiceNamespace';
import { registerVoicePeerAgent } from '../voicePeerRelay';
import { defaultTranscription } from '../voiceSessionApi/sync';
import { PO_VOICE_TOOLS_CONTRACT } from '../voiceToolsContract';
import type { VoiceWorkerUrlRuntime } from '../voiceWorkerClient/sync';
import type { WhisperRuntime } from '../whisper';
import { createCueMethods } from './greeting';
import { voiceReplyGuidance } from './prompt';
import { VoiceReceipts } from './receipts';
import { createVoiceSwitchOutcomes } from './switchOutcomes';
import { createVoiceServerDependencies } from './sync';

// Bind media authority to one Effect invocation, never to shared session state.
const controlSource = Context.Reference<PoHubMediaRegistration | undefined>('po/voice/controlSource', {
  defaultValue: () => undefined,
});
const modeRequester = Context.Reference<PoClientMetadata | undefined>('po/voice/modeRequester', {
  defaultValue: () => undefined,
});
function mediaTransport(source?: PoHubMediaRegistration) {
  if (!source) return undefined;
  return {
    resolveMediaRegistration(client: PoClientMetadata, rotate?: boolean) {
      return !rotate && source.logicalDeviceId === client.deviceId && source.instanceId === client.instanceId
        ? source
        : undefined;
    },
  };
}

function transferDevice(selection?: VoiceDeviceSelection, revision?: string): VoiceDeviceSelection | undefined {
  const { targetDeviceId, registrationId, deviceCatalogRevision } = selection ?? {};
  if (targetDeviceId === undefined && registrationId === undefined && deviceCatalogRevision === undefined)
    return undefined;
  return { targetDeviceId, registrationId, deviceCatalogRevision: deviceCatalogRevision ?? revision };
}

const voiceError = (cause: unknown) =>
  new VoiceControlError({ message: cause instanceof Error ? cause.message : String(cause), cause });
const voiceIo = <A>(operation: () => Promise<A>) => Effect.tryPromise({ try: operation, catch: voiceError });

const SOURCE = '@agimon-ai/po-voice';
/** Without the targets, so it stays the same for the whole call. */
const LIVE_TRANSFER_DESCRIPTION =
  'Transfer voice to another session or device, only on explicit user intent. Call network.list({ voice: true }) first for the current target numbers and revision. An outdated revision moves nothing and returns the current list with the authorized devices. A request is not a committed handoff.';
/** The longest side of the small pictures in Fast's history. They show where it was, not what the text says. */
const STATE_SIDE = 200;
const PO_VOICE_REPLIES_MODE_ID = 'voice-replies';
/** The `po-voice` status while this session holds the Live route; the rail parses the `voice live:` prefix. */
const LIVE_STATUS = 'voice live: on';
const when = {
  state: { mode: PO_VOICE_AUTO_MODE_ID },
  attribution: { kind: 'mode' as const, name: PO_VOICE_AUTO_MODE_ID },
};

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .filter((part: { type?: string }) => part.type === 'text')
        .map((part: { text?: string }) => part.text ?? '')
        .join('')
    : '';
}

interface JournalMessage {
  role?: string;
  content?: unknown;
  customType?: string;
  details?: { relayId?: unknown };
}

const journalMessage = (entry: Record<string, unknown>): JournalMessage | undefined =>
  entry.message as JournalMessage | undefined;

/** The scope a session's Voice binds its shared services in; the mount passes its level's scope service. */
export type VoiceServerScope = Pick<PoServerScopeService, 'resolve' | 'follow' | 'provide'>;

/** A session's Voice surfaces and lifecycle, built once per session root. */
export interface VoiceServer {
  readonly tools: readonly import('@agimon-ai/po-core/headless').PoHeadlessTool[];
  readonly greetingMethod: PoServerMethod;
  readonly workCueMethod: PoServerMethod;
  readonly methods: readonly PoServerMethod[];
  readonly fastSwitch: PoServerMethod;
  readonly controlV2: PoServerMethod;
  readonly dictation: VoiceDictationDelivery;
  retire(): Promise<void>;
  readonly api: readonly PoApi[];
  readonly hooks: readonly PoHeadlessHook[];
  /** The `voice-auto` mode, registered with the session mode catalog by the root. */
  readonly mode: ModeOwner;
  /** Runs once the session's surfaces are registered; never reopens the microphone. */
  start(): void;
  /**
   * Binds locale, the voice tool registry, the peer agent, and the host-wide Live attachment in `scope`.
   * The enclosing Effect scope releases every binding.
   */
  mount(scope: VoiceServerScope): Effect.Effect<void, never, Scope.Scope>;
  close(): Promise<void>;
}

/** Wait only before admission. Never invoke a prompt twice to recover an uncertain receipt. */
export async function withVoiceReadiness<T>(
  host: Pick<PoHeadlessHostService, 'awaitDispatchReady' | 'assertActive'>,
  lifetime: AbortSignal,
  current: () => boolean,
  enter: () => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
  signal.throwIfAborted();
  if (host.awaitDispatchReady) await host.awaitDispatchReady({ signal });
  signal.throwIfAborted();
  if (!current()) throw new Error('The Live Voice route changed before admission.');
  host.assertActive();
  return enter();
}

const MAIN_WAKES: readonly MainWake[] = ['blocked', 'stuck', 'remaining', 'check', 'paused', 'handoff', 'unsure'];

/** A review is a host event, never a typed submission of the person's words or journal evidence. */
export async function wakeMain(
  session: Pick<PoHeadlessHostService['context']['session'], 'admitMessage'>,
  signal: AbortSignal,
  marker: number,
  reason: MainWake,
  requestId: string,
): Promise<void> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(marker) || marker < 0 || !MAIN_WAKES.includes(reason))
    throw new Error('Invalid Fast review metadata.');
  if (!session.admitMessage) throw new Error('Fast review admission unavailable.');
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const acknowledgement = session
      .admitMessage(
        {
          type: 'po-fast-progress',
          text: wakeText(marker, reason),
          display: false,
        },
        'steer',
        requestId,
      )
      .then(async (receipt) => {
        if (!receipt || typeof receipt.settled?.then !== 'function') throw new Error('Missing Fast review receipt.');
        if (receipt.requestId !== requestId) {
          void receipt.settled.catch(() => undefined);
          throw new Error('Mismatched Fast review receipt.');
        }
        await receipt.settled;
      });
    await Promise.race([acknowledgement, aborted]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** Only playback returns a settlement. Live publication booleans are not playout receipts. */
export async function deliverVoiceLine(
  deliver: () => Promise<boolean | NarrationPlaybackOutcome>,
  onDelivery?: (state: 'started' | 'completed' | 'interrupted' | 'unknown') => void,
): Promise<boolean> {
  let receipt: 'completed' | 'interrupted' | 'unknown' = 'unknown';
  try {
    const outcome = await deliver();
    if (outcome === 'completed' || outcome === 'interrupted') receipt = outcome;
    return outcome === true || outcome === 'completed';
  } finally {
    onDelivery?.(receipt);
  }
}
/** Native session operations. Configuration and browser media are supplied by the server mount. */
export function createVoiceServer(
  host: PoHeadlessHostService,
  broker?: VoiceMediaBroker,
  homeDirectory?: string,
  hubToken?: string,
  peerAgents?: PoPeerAgentRegistry,
  requestApi?: PoApiContext['requestApi'],
  load: () => PoConfig = () => {
    throw new Error('Voice requires injected session configuration.');
  },
  speech?: VoiceSpeech,
  fileSystem?: FileSystem,
  packageResource: PoPackageResource = EMPTY_PACKAGE_RESOURCE,
  telemetry?: VoiceWorkerAutoCaptureTelemetrySink,
  directEvents?: PoDirectEventBus,
  mediaRelease?: HostMediaReleaseStore,
  sessionName?: () => string | undefined,
  publishVoicePresence?: (presence: PoSessionVoicePresence | undefined) => void,
  whisperRuntime?: WhisperRuntime,
  workerThreads?: Pick<PoWorkerThreadsService, 'startVoiceWorker'>,
  path?: Pick<Path.Path, 'join' | 'resolve'>,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
  workerUrlRuntime?: VoiceWorkerUrlRuntime,
  logger?: VoiceLogger,
): VoiceServer {
  // Read per message: language and person locale are optional and may rebind while the session runs.
  let mountedScope: VoiceServerScope | undefined;
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    mountedScope
      ?.resolve(PO_LANG_CONTRACT)
      ?.t(mountedScope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    formatMessage(fallback, vars);
  const execution = host.context;
  if (!broker || !homeDirectory) throw new Error('Voice requires the session media broker and configured server home.');
  const clock = new SystemClock();

  const config = (forReplies = false) => {
    const voice = load().voice;
    if (!voice)
      throw new Error(
        forReplies
          ? 'Configure Voice before enabling spoken replies.'
          : 'Configure Voice in settings before starting capture.',
      );
    return resolveVoiceConfig(
      voice,
      forReplies ? mountedScope?.resolve(PO_CONFIG_CONTRACT)?.getSnapshot().harness.profileVoice : undefined,
    );
  };
  const sessionLifetime = new AbortController();
  // Direct callers use the dependency-free adapter until the host binds its mount context.
  let context = Context.empty();
  const run = <A, E>(program: Effect.Effect<A, E>) =>
    Effect.runPromiseWith(context)(program, { signal: sessionLifetime.signal });
  const runControl = <A, E>(program: Effect.Effect<A, E>, source?: PoHubMediaRegistration) =>
    run(Effect.provideService(program, controlSource, source));
  const { spoolDirectory, clientFactory, synthesizer, readiness, supportsLive, liveSignInHint } =
    createVoiceServerDependencies({
      homeDirectory,
      sessionId: execution.sessionId,
      repoRoot: execution.repoRoot,
      environment: { ...execution.environment },
      media: broker.media,
      speech,
      load,
      fileSystem,
      readinessSignal: sessionLifetime.signal,
      ...(whisperRuntime ? { whisperRuntime } : {}),
      ...(workerThreads ? { workerThreads } : {}),
      ...(path ? { path } : {}),
      ...(infrastructureRuntime ? { infrastructureRuntime } : {}),
      ...(workerUrlRuntime ? { workerUrlRuntime } : {}),
      ...(logger ? { logger } : {}),
    });
  // The Live line is only ever cleared by the code that set it, so a daily-work or dictation status survives.
  let liveStatusShown = false;
  const publishStatus = (value: string | undefined): void => {
    liveStatusShown = false;
    execution.client.setStatus('po-voice', value);
  };
  const notify: VoiceUi['notify'] = (body, level = 'info') => {
    void execution.client.notify({ body, level });
  };
  // Without a mounted host sink, emit nothing rather than owning a session exporter.
  const sessionTelemetry: VoiceWorkerAutoCaptureTelemetrySink = telemetry ?? {
    recordEvent: () => undefined,
    recordError: () => undefined,
    shutdown: async () => undefined,
  };
  broker.setTelemetry(sessionTelemetry);
  const generationRetirement = new AbortController();
  let combinedLease: { role: AbortSignal; client: AbortSignal; signal: AbortSignal } | undefined;
  const admissionSignal = () => {
    const client = broker.clientSignal;
    const role = speech?.roleSignal?.();
    if (!role) return client;
    // A ticket rechecks signal identity as well as cancellation at delivery.
    if (combinedLease?.role !== role || combinedLease.client !== client)
      combinedLease = { role, client, signal: AbortSignal.any([role, client]) };
    return combinedLease.signal;
  };
  const dictation = new VoiceDictationDelivery(execution.sessionId, directEvents, () => broker.mediaRegistration);
  const manual = new VoiceWorkerSessionController({ load }, clock, clientFactory, {
    dictation,
    loadConfig: config,
    spoolDirectory,
    environment: { ...execution.environment },
    telemetry: sessionTelemetry,
  });
  const manualUi: VoiceUi = {
    notify,
    setStatus: (_key, value) => publishStatus(value),
    setIndicator: () => undefined,
  };
  const autoUi: AutoCaptureUi = {
    notify,
    setStatus: (value) => publishStatus(value),
    setIndicator: () => undefined,
  };
  const modelClient = (reference: string | undefined) =>
    resolveVoiceModel({
      reference,
      completion: execution.textCompletion,
      tiers: mountedScope?.resolve(PO_MODEL_TIERS_CONTRACT),
      assertActive: () => host.assertActive(),
    });
  let closed = false;
  let owner: ModeOwner | undefined;
  let toolRegistrations: Array<{ dispose(): void }> = [];
  let registeredTools: 'none' | 'session' | 'global' = 'none';
  let registeredTransfer = false;
  let resetting: Promise<void> | undefined;
  let startup:
    | {
        requestId: string;
        timer: ReturnType<SystemClock['setTimeout']>;
        source?: PoHubMediaRegistration;
        cold: boolean;
      }
    | undefined;
  const clearStartup = () => {
    if (startup) {
      clock.clear(startup.timer);
      broker.clearRequestedDevice(startup.requestId);
    }
    startup = undefined;
    broker.onActivationRejected = undefined;
  };
  const activationWaiters = new Set<() => void>();
  // `picked` is the mode this session last chose; `lastRun` the mode that last actually started here.
  let picked: VoiceMode | undefined;
  let idleMuted = false;
  let lastRun: VoiceMode | undefined;
  const sessionMode = (): VoiceMode => (supportsLive ? (picked ?? load().voice?.mode ?? 'legacy') : 'legacy');
  const receipts = new VoiceReceipts(execution.sessionId, directEvents);
  const selectReceiptOwner = () => {
    const route = liveAgent.selectedRoute;
    const mediaRegistration = broker.mediaRegistration;
    const sourceRegistration = route ? route.mediaRegistration : mediaRegistration;
    if (closed || !mediaRegistration || !sourceRegistration || (!route && mode.state !== 'active')) {
      receipts.select();
      return;
    }
    receipts.select({
      mediaRegistration,
      sourceRegistration,
      activation: route?.transactionId ?? mode.activationId,
      lease: broker.clientSignal,
    });
  };
  const admitVoice = (input: PoVoicePromptRequest) => {
    selectReceiptOwner();
    return receipts.observe(input, (request) => execution.session.admitVoicePrompt!(request));
  };
  const voiceSelected = () => host.context.selection.state?.['mode']?.includes(PO_VOICE_AUTO_MODE_ID) ?? false;
  let publishedVoicePresence: PoSessionVoicePresence | undefined;
  const computeVoicePresence = (): PoSessionVoicePresence | undefined => {
    if (closed) return undefined;
    if (liveAgent.selectedRoute !== undefined) {
      return { mode: 'live', state: idleMuted ? 'muted' : 'active' };
    }
    if (mode.state === 'starting') {
      return { mode: mode.selectedMode === 'live' ? 'live' : 'daily', state: 'connecting' };
    }
    if (mode.state !== 'disabled') {
      return {
        mode: mode.selectedMode === 'live' ? 'live' : 'daily',
        state: mode.microphoneMuted ? 'muted' : 'active',
      };
    }
    return undefined;
  };
  const syncVoicePresence = (): void => {
    if (!publishVoicePresence) return;
    const next = computeVoicePresence();
    if (publishedVoicePresence?.mode === next?.mode && publishedVoicePresence?.state === next?.state) return;
    publishedVoicePresence = next;
    publishVoicePresence(next);
  };
  const changed = () => {
    selectReceiptOwner();
    for (const wake of activationWaiters) wake();
    owner?.publish();
    syncVoicePresence();
    if (!closed && (mode.state !== 'disabled' || liveAgent.selectedRoute)) revokeReplies();
    const selectedGlobal = !closed && liveAgent.selectedRoute !== undefined;
    if (selectedGlobal && !liveStatusShown && mode.state === 'disabled' && manual.state === 'idle') {
      execution.client.setStatus('po-voice', LIVE_STATUS);
      liveStatusShown = true;
    } else if (!selectedGlobal && liveStatusShown) {
      publishStatus(undefined);
    }
    if (!closed && !startup && mode.state === 'disabled') {
      // Global Live has its own status and tools. Selecting the legacy mode would hide ask_user_question.
      // A retry must see the committed off state. Otherwise cleanup + retry
      // looks like an unchanged selection and the owner never starts.
      if (voiceSelected() && !resetting)
        resetting = run(select(false))
          .catch(reportFailure)
          .finally(() => {
            resetting = undefined;
          });
    }
    syncVoiceNamespace(selectedGlobal || mode.state === 'active');
    const next: typeof registeredTools = closed
      ? 'none'
      : mode.state === 'active'
        ? 'session'
        : selectedGlobal
          ? 'global'
          : 'none';
    // Never depends on the targets. Their revision changes with every session, and a turn of the main agent is lost
    // when a tool is registered again while its request is prepared.
    const transfers = next === 'global' && liveAgent.nativeTransferAllowed;
    if (next === registeredTools && transfers === registeredTransfer) return;
    for (const registration of toolRegistrations) registration.dispose();
    const transferTool = exposedTools.find((tool) => tool.name === 'transfer_voice');
    if (next === 'global' && !transferTool) throw new Error('Global Voice transfer tool is unavailable.');
    toolRegistrations =
      next === 'session'
        ? exposedTools.map((tool) => host.registerTool(tool))
        : next === 'global'
          ? [
              ...(transfers
                ? [host.registerTool({ ...transferTool!, description: LIVE_TRANSFER_DESCRIPTION, when: undefined })]
                : []),
              host.registerResource({
                name: 'po-use-live-voice',
                pinned: true,
                description: 'Cooperate with the Live Voice intermediary, spoken outcomes and feedback.',
                kind: 'skill',
                read: () => packageResource.read(import.meta.url, 'src/prompts/po-use-voice/SKILL.md'),
              }),
            ]
          : [];
    registeredTools = next;
    registeredTransfer = transfers;
  };
  let liveCall: BackgroundWorkProviderHandle | undefined;
  const publishRoute = async () => {
    changed();
    liveCall?.update();
    try {
      await owner?.flushProjection?.();
    } catch (error) {
      // A released route is already fenced. A session that closes cannot store that, and must not hold up the teardown.
      if (liveAgent.selectedRoute) throw error;
      void sessionTelemetry.recordEvent('voice.live.fast.stop.failed', { owner: 'liveAgentSession' });
    }
  };
  let codemode: PoCodemodeService | undefined;
  let voiceNamespace: { dispose(): void } | undefined;
  /** Scripts can talk only while there is a voice to talk with. */
  const syncVoiceNamespace = (talking: boolean): void => {
    if (!codemode || closed || !talking) {
      voiceNamespace?.dispose();
      voiceNamespace = undefined;
    } else
      voiceNamespace ??= codemode.register(
        SOURCE,
        createVoiceNamespace({ sessionId: execution.sessionId, say: sayAloud }),
      );
  };
  /** The agent's lines and Fast's lines share one voice, so they never overlap. */
  const mouth = new Mouth(
    (text, signal, onDelivery) => speakLine(text, signal, onDelivery),
    () => {
      void sessionTelemetry.recordEvent('voice.live.fast.line.failed', { owner: 'fastComputerUse' });
    },
  );
  const sayAloud = (text: string, signal: AbortSignal): Promise<boolean> => mouth.say(text, signal);
  const speakLine = async (
    text: string,
    signal: AbortSignal,
    onDelivery?: (state: 'started' | 'completed' | 'interrupted' | 'unknown') => void,
  ): Promise<boolean> => {
    return deliverVoiceLine(async () => {
      const request = createNarrationRequest(text);
      if (!request)
        throw new VoiceControlError({ message: 'That line cannot be spoken. Use one short plain sentence.' });
      if (liveAgent.selectedRoute) return liveAgent.say(request.text, signal, context);
      if (mode.state !== 'active') return false;
      if (mode.selectedMode !== 'live') return mode.narrateAgent(request.text, signal);
      await live.publishNarration(request.text);
      await Effect.runPromiseWith(context)(Effect.sleep(speechMilliseconds(request.text)), { signal });
      return true;
    }, onDelivery);
  };
  let notifyRoute = publishRoute;
  const history = new VoiceHistory(
    execution.session,
    () => {
      void sessionTelemetry.recordEvent('voice.live.history.failed', { owner: 'liveAgentSession' });
    },
    () => context,
  );
  // The admission object is the capability. Never resolve authority from a model or a journal row.
  const originalWords = new WeakMap<LiveAdmission, string>();
  const liveAgent = new LiveAgentSession(
    execution.sessionId,
    hubToken,
    async (text, context, admission) => {
      const { registration, isRouteCurrent, ...request } = admission;
      if (!registration || !execution.session.admitVoicePrompt) throw new Error('Voice admission unavailable.');
      const role = speech?.roleSignal?.();
      const lifetime = AbortSignal.any([sessionLifetime.signal, generationRetirement.signal, ...(role ? [role] : [])]);
      const conversation = execution.session.conversationId;
      const routeValid = () =>
        !closed &&
        !lifetime.aborted &&
        isRouteCurrent?.() === true &&
        execution.session.conversationId === conversation;
      const current = () => routeValid() && request.isCurrent?.() === true;
      if (!current()) throw new Error('The Live Voice route changed before admission.');
      return withVoiceReadiness(host, lifetime, current, () => {
        if (fast.ready) {
          const origin = { ...admission, isRouteCurrent: routeValid };
          originalWords.set(origin, text);
          return fast.admit(text, context, origin);
        }
        // Main receives the indexed Voice tail at model dispatch, not a stale copy at enqueue.
        // Preserve Live's request ID, placement and settlement callbacks for the actual main run.
        return admitVoice({
          ...request,
          registration,
          text,
          isCurrent: current,
          ...(context ? { context: { type: VOICE_CONTEXT_MESSAGE_TYPE, text: context, display: false } } : {}),
        });
      });
    },
    () => notifyRoute(),
    {
      client: execution.client,
      async outcome() {
        // Newest first, so a long session reads only back to its last reply.
        for await (const entry of execution.session.entriesNewestFirst({ type: 'message' })) {
          const message = journalMessage(entry);
          if (message?.role === 'assistant') return messageText(message.content);
        }
        return '';
      },
      async messages(limit) {
        const rows = await history.query('live', limit);
        return rows.map(({ kind, text }) => ({
          role: kind === 'person' ? ('user' as const) : ('assistant' as const),
          text: kind === 'fast' ? 'Fast: ' + text : kind === 'live' ? 'Live: ' + text : text,
        }));
      },
      contextMetadata() {
        const workspaceLabel = workspaceLabelFromPath(execution.repoRoot || execution.cwd);
        const activeModes = execution.readRuntimeSetup?.()?.selection.modes;
        return {
          ...(workspaceLabel ? { workspaceLabel } : {}),
          ...(activeModes?.length ? { activeModes } : {}),
        };
      },
    },
    sessionTelemetry,
    history,
    logger,
  );
  const legacy = new VoiceWorkerAutoCaptureController({
    loadConfig: config,
    spoolDirectory,
    clock,
    clientFactory,
    async resolveActivation(reference) {
      const model = await modelClient(reference);
      if (!model)
        throw new Error(
          reference
            ? `Voice model is not available: ${reference}. Choose another, or add a Fast model in Settings.`
            : 'Voice has no model. Add a Fast model under Model tiers in Settings.',
        );
      return {
        corrector: new VoiceCommandCorrector(model, undefined, mountedScope, sessionTelemetry),
        adjudicator: new VoiceTranscriptAdjudicator(model, clock, undefined, mountedScope, sessionTelemetry),
        fallbackNarrator: new VoiceTurnFallbackNarrator(model, {}, sessionTelemetry),
      };
    },
    tts: new ClientTtsAdapter(broker.media, clock, synthesizer),
    generationRetirement: generationRetirement.signal,
    admissionAuthority: () => {
      const registration = broker.mediaRegistration;
      if (!registration || generationRetirement.signal.aborted || admissionSignal().aborted) return undefined;
      return { ownershipEpoch: ownership.leaseGeneration(), registration, signal: admissionSignal() };
    },
    async deliver(text, intent, request, ticket) {
      host.assertActive();
      const registration = ticket?.registration;
      if (generationRetirement.signal.aborted || admissionSignal().aborted || registration !== broker.mediaRegistration)
        throw new VoiceControlError({ message: 'Voice authority changed.' });
      if (!registration || !execution.session.admitVoicePrompt) throw new Error('Voice admission unavailable.');
      const placement = intent === 'queuedFollowUp' ? 'followUp' : 'interrupt';
      try {
        const receipt = await admitVoice({
          registration,
          text,
          requestId: voiceDeliveryRequestId(request),
          requestedDelivery: placement,
          clientMetadata: broker.clientMetadata,
        });
        recordVoiceStage(sessionTelemetry, 'voiceServer', { stage: 'admission', admission: 'accepted', placement });
        return receipt;
      } catch (error) {
        recordVoiceStage(sessionTelemetry, 'voiceServer', { stage: 'admission', admission: 'uncertain', placement });
        throw error;
      }
    },
    manualState: () => manual.state,
    onActivationStateChange: changed,
    telemetrySink: sessionTelemetry,
  });
  interface NarrationAttempt {
    epoch: number;
    claimed?: boolean;
    finalText?: string;
    phase?: 'update' | 'final';
    outcome: 'invalid' | 'playing' | NarrationPlaybackOutcome;
  }
  interface NativeVoiceRun {
    runId: string;
    turnId?: string;
    generation: number;
    replySignal?: AbortSignal;
    narrationAttempted: boolean;
    supersededFor?: string;
    obligationEpoch: number;
    attempts: Map<string, NarrationAttempt>;
    finalText?: string;
  }
  const nativeRuns = new Map<string, NativeVoiceRun>();
  const pendingStarts = new Map<string, () => void>();
  // Session-local: a resumed request can settle under another native run id.
  const claimedReplies = new Set<string>();
  let currentReply: AbortController | undefined;
  const narrationDrains = new Set<NativeVoiceRun>();
  // Capture the epoch at start, not playback completion: later work can race the speaker.
  const invalidateFinal = (run: NativeVoiceRun) => {
    run.obligationEpoch += 1;
    delete run.finalText;
  };
  const finalCandidate = (run: NativeVoiceRun, attempt: NarrationAttempt) => {
    if (attempt.phase !== 'final' || attempt.outcome !== 'completed') return attempt.outcome;
    return attempt.epoch === run.obligationEpoch ? 'fulfilled_final' : 'superseded_by_later_work';
  };
  const terminalObligation = (run: NativeVoiceRun) =>
    Array.from(run.attempts.values()).some((attempt) => finalCandidate(run, attempt) === 'fulfilled_final')
      ? 'fulfilled_final'
      : 'unfulfilled_final';
  let voiceGeneration = 0;
  const sourceRuns = () =>
    [...nativeRuns.values(), ...narrationDrains].filter(
      (run) => run.generation === voiceGeneration && !run.replySignal,
    );
  const ownership = new SessionVoiceOwnership(
    (id) => sourceRuns().filter((run) => run.supersededFor !== id).length,
    () => clock.now(),
  );
  const cancelUnfulfilled = (run: NativeVoiceRun) => {
    const request = ownership.snapshot().handoff;
    return request && request.requestId !== run.supersededFor && ownership.cancelTransfer(request.requestId);
  };
  const reportFailure = (error: unknown) => notify(error instanceof Error ? error.message : String(error), 'error');
  const runIdFrom = (event: unknown): string | undefined =>
    typeof event === 'object' && event !== null && 'runId' in event && typeof event.runId === 'string'
      ? event.runId
      : undefined;
  const live = new LiveVoiceController({
    host: broker.live,
    clock,
    ...(logger ? { logger } : {}),
    manualState: () => manual.state,
    contextText: () => `Session ${execution.sessionId}. Workspace ${execution.repoRoot}.`,
    isBusy: () => nativeRuns.size > 0,
    send: () => {
      throw new Error('Live voice requires a correlated request.');
    },
    async sendRequest(requestId, text) {
      host.assertActive();
      const registration = broker.mediaRegistration;
      if (!registration || !execution.session.admitVoicePrompt) return 'rejected';
      const generation = voiceGeneration;
      const isCurrent = () => !closed && generation === voiceGeneration && live.state === 'active';
      await admitVoice({
        registration,
        text,
        requestId,
        requestedDelivery: 'steer',
        clientMetadata: broker.clientMetadata,
        isCurrent,
        onAdmission: () => {
          if (isCurrent()) live.trackAgentRequest(requestId);
        },
        onPlacement: ({ consumingRunId }) => {
          if (!isCurrent()) return;
          const run = nativeRuns.get(consumingRunId);
          if (run) invalidateFinal(run);
          live.placeAgentRequest(requestId, consumingRunId);
        },
        onSettlement: () => {
          if (isCurrent()) live.dropUnplacedRequest(requestId);
        },
      });
      return 'submitted';
    },
    log: (event) => {
      void sessionTelemetry.recordEvent(event, {});
    },
    onActivationStateChange: changed,
  });
  const mode = new VoiceModeController({ legacy, live, getMode: sessionMode });
  const waitForCapture = (deadline: number) =>
    Effect.callback<void>((resume) => {
      const wake = () => {
        if (mode.state === 'starting') return;
        activationWaiters.delete(wake);
        resume(Effect.void);
      };
      activationWaiters.add(wake);
      wake();
      return Effect.sync(() => {
        activationWaiters.delete(wake);
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: Math.max(0, deadline - performance.now()),
        orElse: () => Effect.fail(new VoiceControlError({ message: 'Voice target readiness deadline expired.' })),
      }),
    );
  let listener: IManualTranscriptionService | undefined;
  /** The person's own words, delivered to the main agent with their authority. */
  const toMain = async (admission: LiveAdmission, signal: AbortSignal): Promise<void> => {
    const { registration, clientMetadata, isRouteCurrent, requestId: origin } = admission;
    const text = originalWords.get(admission);
    originalWords.delete(admission);
    if (!text || !registration || !isRouteCurrent || !execution.session.admitVoicePrompt)
      throw new Error('Voice admission unavailable.');
    const lifetime = AbortSignal.any([
      sessionLifetime.signal,
      generationRetirement.signal,
      ...(signal ? [signal] : []),
    ]);
    const current = () => !closed && !lifetime.aborted && isRouteCurrent();
    await liveAgent.handoff(
      {
        registration,
        clientMetadata,
        requestId: crypto.randomUUID(),
        requestedDelivery: liveAgent.mainBusy ? 'followUp' : 'steer',
        isCurrent: current,
        text,
      },
      (request) => withVoiceReadiness(host, lifetime, current, () => admitVoice(request)),
      origin,
    );
  };
  /** When the main agent last said something in the chat. */
  let mainSaidAt = 0;
  const fast = new FastComputerUse({
    execution,
    telemetry: sessionTelemetry,
    async transcribe(wav, signal) {
      listener ??=
        speech?.transcription ??
        defaultTranscription(
          execution.repoRoot,
          homeDirectory,
          fileSystem,
          { ...execution.environment },
          () => load(),
          whisperRuntime,
          infrastructureRuntime,
        );
      try {
        return (await listener.transcribe(decodeAudioBase64(wav), 'audio/wav', signal)).transcript;
      } catch (error) {
        if (error instanceof ManualTranscriptionError && error.kind === 'empty_transcript') return '';
        throw error;
      }
    },
    control: () => mountedScope?.resolve(COMPUTER_CONTROL_CONTRACT),
    tiers: () => mountedScope?.resolve(PO_MODEL_TIERS_CONTRACT),
    models: () => {
      const live = load().voice?.live;
      return [live?.fastModel, live?.fastModel2, live?.fastModel3].filter((model) => model !== undefined);
    },
    voice: liveAgent,
    speak: (text, signal, onDelivery) => mouth.say(text, signal, onDelivery).catch(() => false),
    speakNow: (text, signal, onDelivery) => mouth.sayNow(text, signal, onDelivery),
    tellLive: (text, aloud) => liveAgent.tell(text, aloud),
    wakeMain(marker, reason, requestId) {
      return wakeMain(
        execution.session,
        AbortSignal.any([generationRetirement.signal, sessionLifetime.signal]),
        marker,
        reason,
        requestId,
      );
    },
    handOver: toMain,
    async shrink({ data, mimeType }) {
      const { resizeImage } = await import('@agimon-ai/po-core/images');
      const small = await resizeImage(decodeAudioBase64(data), mimeType, {
        maxWidth: STATE_SIDE,
        maxHeight: STATE_SIDE,
      });
      return small ? { data: small.data, mimeType: small.mimeType } : undefined;
    },
    note: (text) => notify(text),
    sessionName: () => sessionName?.(),
    status: (text) => execution.client.setStatus(FAST_STATUS_KEY, text),
    t,
  });
  liveAgent.onRouteReset = () => {
    void fast.turnOff().catch(() => sessionTelemetry.recordEvent('voice.live.fast.stop.failed', {}));
    fast.resetConversation();
  };
  const registry = createPoVoiceToolsService(crypto.randomUUID());
  const tools = registry.bindSession(execution.sessionId);
  const select = (enabled: boolean, modeId: string = PO_VOICE_AUTO_MODE_ID) =>
    voiceIo(async () => {
      const current = host.context.selection.state?.['mode'] ?? [];
      if (current.includes(modeId) === enabled) return;
      const modes = current.filter((id) => id !== modeId);
      let settlement: Promise<{ phase: string }> | undefined;
      await host.changeSelection(
        {
          axis: 'state',
          key: 'mode',
          values: enabled ? [...modes, modeId] : modes,
        },
        {
          onAccepted: (admission) => {
            settlement = admission.settled;
          },
        },
      );
      if (!enabled && modeId === PO_VOICE_AUTO_MODE_ID && settlement && (await settlement).phase !== 'complete')
        throw new VoiceControlError({ message: 'Voice reset failed.' });
    });
  let replyLease: AbortSignal | undefined;
  const repliesActive = () =>
    !closed && !!replyLease && !replyLease.aborted && mode.state === 'disabled' && !liveAgent.selectedRoute;
  const stopReplies = async () => {
    if (!replyLease) return;
    replyLease.removeEventListener('abort', revokeReplies);
    replyLease = undefined;
    currentReply?.abort();
    currentReply = undefined;
    voiceGeneration += 1;
    nativeRuns.clear();
    if (!closed) owner?.publish();
    await legacy.disableReplies();
  };
  function revokeReplies() {
    void stopReplies().catch((error: unknown) => notify(String(error), 'error'));
  }
  const selectedMedia = () =>
    liveAgent.nativeTransferAllowed ? liveAgent.selectedRoute?.mediaRegistration : undefined;
  // Metadata identifies a device, never its authority. A takeover may change the
  // connection, but not the host or principal, and must CAS the current owner.
  const assertSource = (client?: PoClientMetadata, incoming?: PoHubMediaRegistration, takeoverGeneration?: number) => {
    speech?.roleSignal?.().throwIfAborted();
    const live = selectedMedia();
    const source = live ?? broker.mediaRegistration;
    if (!source && takeoverGeneration === undefined) return;
    if (
      !source ||
      !incoming ||
      incoming.verifiedPrincipal !== source.verifiedPrincipal ||
      incoming.originHostId !== source.originHostId ||
      incoming.logicalDeviceId !== client?.deviceId ||
      incoming.instanceId !== client.instanceId
    )
      throw new VoiceControlError({ message: 'deviceUnavailable' });
    if (takeoverGeneration !== undefined) {
      if (broker.owner?.generation !== takeoverGeneration || incoming.hubConnectionId === source.hubConnectionId)
        throw new VoiceControlError({ message: 'deviceUnavailable' });
      return;
    }
    // Live and the session rotate independent leases on the same authenticated hub.
    const matches = (lease?: PoHubMediaRegistration) =>
      lease?.registrationId === incoming.registrationId &&
      lease.registrationGeneration === incoming.registrationGeneration &&
      lease.mediaConnectionId === incoming.mediaConnectionId &&
      lease.hubConnectionId === incoming.hubConnectionId &&
      lease.verifiedPrincipal === incoming.verifiedPrincipal &&
      lease.originHostId === incoming.originHostId;
    if (live && matches(live)) return;
    if (
      source.hubConnectionId !== incoming.hubConnectionId ||
      source.logicalDeviceId !== incoming.logicalDeviceId ||
      source.instanceId !== incoming.instanceId ||
      !matches(broker.mediaRegistration) ||
      !broker.ownsClient(client)
    )
      throw new VoiceControlError({ message: 'deviceUnavailable' });
  };
  const unregister = ownership.register({
    media: broker.media,
    label: () => sessionName?.()?.trim() || 'Voice session',
    eligible: true,
    controller: {
      get state() {
        return mode.state;
      },
      get activationError() {
        return mode.activationError;
      },
      async prepareActivation(targetDeadlineMono) {
        const generation = ownership.leaseGeneration();
        const check = () => {
          if (
            generationRetirement.signal.aborted ||
            performance.now() >= targetDeadlineMono ||
            generation !== ownership.leaseGeneration() ||
            !!liveAgent.selectedRoute ||
            !!startup ||
            idleMuted
          )
            throw new VoiceControlError({ message: 'Voice target is unavailable.' });
        };
        check();
        await runControl(preflight('legacy'), broker.mediaRegistration);
        check();
      },
      async activateVoice(activationRequestId, targetDeadlineMono = performance.now() + 10_000, dailyHandoff) {
        // A Daily handoff explicitly selects Daily, regardless of the idle session's default.
        if (dailyHandoff && mode.state === 'disabled' && !liveAgent.selectedRoute && !idleMuted) picked = 'legacy';
        const generation = ownership.leaseGeneration();
        const current = () =>
          !generationRetirement.signal.aborted &&
          performance.now() < targetDeadlineMono &&
          generation === ownership.leaseGeneration() &&
          sessionMode() !== 'live';
        const activate = () =>
          run(
            Effect.gen(function* () {
              if (sessionMode() === 'live')
                return yield* Effect.fail(
                  new VoiceControlError({ message: 'Live Voice uses the host-global companion, not session media.' }),
                );
              if (replyLease) yield* voiceIo(stopReplies);
              if (!current()) return yield* Effect.fail(new VoiceControlError({ message: 'Voice target changed.' }));
              yield* voiceIo(() => mode.activate(autoUi));
              if (!current()) {
                yield* voiceIo(() => mode.deactivate(autoUi));
                return yield* Effect.fail(new VoiceControlError({ message: 'Voice target changed.' }));
              }
              const selection = mode.state === 'starting' || mode.state === 'active' ? select(true) : Effect.void;
              yield* selection.pipe(
                Effect.andThen(waitForCapture(targetDeadlineMono)),
                Effect.tapError(() =>
                  voiceIo(() => mode.deactivate(autoUi)).pipe(
                    Effect.catch((error) => Effect.sync(() => reportFailure(error))),
                  ),
                ),
              );
              if (!current()) {
                yield* voiceIo(() => mode.deactivate(autoUi));
                return yield* Effect.fail(new VoiceControlError({ message: 'Voice target changed.' }));
              }
              if (mode.state === 'active') {
                lastRun = 'legacy';
                idleMuted = false;
              }
              tools.setActive(mode.state === 'active');
            }).pipe(Effect.tapError((error) => Effect.sync(() => startFailed(error)))),
          );
        // This delivery belongs to the already committed switch. A second switch
        // could queue behind the very application waiting for this acknowledgement.
        if (activationRequestId !== undefined) {
          const attempt = startup;
          if (!attempt || attempt.requestId !== activationRequestId)
            throw new VoiceControlError({ message: 'Voice target changed.' });
          clock.clear(attempt.timer);
          try {
            // A wake request is not capture authority. Wait for the browser's actual lease.
            const source = attempt.source;
            if (source && !broker.mediaRegistration) await broker.waitForCaptureRegistration(targetDeadlineMono);
            const media = broker.mediaRegistration;
            if (startup !== attempt || !current()) throw new VoiceControlError({ message: 'Voice target changed.' });
            if (source) {
              // Initial connect rotates the wake registration. Only the same authenticated
              // endpoint can supply the new lease; warm starts still require an exact match.
              if (!media) throw new VoiceControlError({ message: 'deviceUnavailable' });
              const attached =
                attempt.cold &&
                media.registrationGeneration > source.registrationGeneration &&
                media.hubConnectionId === source.hubConnectionId &&
                media.instanceId === source.instanceId &&
                media.logicalDeviceId === source.logicalDeviceId &&
                media.originHostId === source.originHostId &&
                media.verifiedPrincipal === source.verifiedPrincipal;
              assertSource(broker.clientMetadata, attached ? media : source);
            }
            await runControl(preflight('legacy'), media);
            if (startup !== attempt || media !== broker.mediaRegistration)
              throw new VoiceControlError({ message: 'Voice target changed.' });
            await activate();
          } finally {
            if (startup === attempt) {
              clearStartup();
              if (mode.state === 'disabled') changed();
            }
          }
          return;
        }
        // Hub handoffs enter here without a local command. The hub requires a
        // settled result before handing over media, unlike the command caller.
        const admission = requestModeSwitch(
          host,
          PO_VOICE_AUTO_MODE_ID,
          true,
          activate,
          async () => {
            if (!current()) throw new VoiceControlError({ message: 'Voice target changed.' });
            await runControl(preflight('legacy'), broker.mediaRegistration);
          },
          'voice:hub',
          undefined,
          { key: 'runtime:voice', alwaysApply: true },
        );
        const accepted = await admission;
        if (!accepted || (accepted.status === 'unchanged' && !accepted.collapsed)) await activate();
        else if ((await accepted.settled).phase !== 'complete')
          throw new VoiceControlError({ message: 'Voice activation failed.' });
        if (dailyHandoff && (!voiceSelected() || mode.state !== 'active'))
          throw new VoiceControlError({ message: 'Daily activation did not commit.' });
      },
      deactivateVoice(reason) {
        return run(
          Effect.gen(function* () {
            if (reason !== 'handoff') {
              voiceGeneration += 1;
              nativeRuns.clear();
              clearStartup();
            }
            yield* voiceIo(() => mode.deactivate(autoUi));
            tools.setActive(false);
            if (resetting) yield* voiceIo(() => resetting!);
            yield* select(false);
            if (reason === 'handoff' && voiceSelected())
              return yield* Effect.fail(new VoiceControlError({ message: 'Daily reset did not commit.' }));
          }),
        );
      },
    },
  });
  const bridge = new SessionVoiceOwnershipBridge(ownership, broker, clock, 250, (error) =>
    notify(String(error), 'error'),
  );
  broker.openDailyTarget = async () => {
    const available = () =>
      !closed &&
      !generationRetirement.signal.aborted &&
      !startup &&
      !idleMuted &&
      !liveAgent.selectedRoute &&
      !resetting &&
      mode.state === 'disabled' &&
      !broker.mediaRegistration;
    if (!available()) throw new VoiceControlError({ message: 'Voice target changed.' });
    await runControl(preflight('legacy'), undefined);
    if (!available()) throw new VoiceControlError({ message: 'Voice target changed.' });
    await bridge.synchronize();
  };
  const globalRequest = Effect.fnUntraced(function* (
    action?: GlobalLiveControl['action'],
    sessionId?: string,
    browser?: GlobalLiveControl['browser'],
    client: PoClientMetadata | undefined = broker.clientMetadata,
    takeoverGeneration?: number,
    transferId?: string,
    voiceOutput?: { sessionId: string; silent?: boolean },
  ) {
    if (!requestApi)
      return yield* Effect.fail(
        new VoiceControlError({ message: 'The host-global Live Voice service is unavailable.' }),
      );
    const transport = mediaTransport(yield* controlSource);
    const response = yield* voiceIo(() =>
      requestApi(
        { scope: 'host' },
        'voice',
        new Request(`http://voice.internal/live/${action === undefined ? 'status' : 'control'}`, {
          headers: client ? { [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata(client) } : {},
          ...(action === undefined
            ? {}
            : {
                method: 'POST',
                body: JSON.stringify({
                  action,
                  ...(transferId === undefined ? {} : { transferId }),
                  ...(browser === undefined ? {} : { browser }),
                  ...(sessionId === undefined ? {} : { sessionId }),
                  ...(takeoverGeneration === undefined ? {} : { takeoverGeneration }),
                }),
              }),
        }),
        voiceOutput && transport ? Object.assign(transport, { voiceOutput }) : transport,
      ),
    );
    const value = (yield* voiceIo(() => response.json())) as GlobalLiveStatus & {
      outputSuppressed?: boolean;
      error?: string;
      code?: string;
      owner?: import('../../types/clientMedia').VoiceOwnershipConflict['owner'];
    };
    if (!response.ok) {
      const conflict: import('../../types/clientMedia').VoiceOwnershipConflict | undefined =
        value.code === 'VOICE_OWNERSHIP_CONFLICT' && value.owner ? { code: value.code, owner: value.owner } : undefined;
      return yield* Effect.fail(
        new VoiceControlError({
          message: value.error ?? `Global Live Voice returned HTTP ${String(response.status)}.`,
          ...(conflict ? { conflict } : {}),
        }),
      );
    }
    return value;
  });
  const readStatus = Effect.fnUntraced(function* (client: PoClientMetadata | undefined = broker.clientMetadata) {
    const selectedGlobal = liveAgent.selectedRoute !== undefined;
    // A paired route is driven by another host's Live, so only its local route says it is talking.
    const paired = selectedGlobal && !liveAgent.nativeTransferAllowed;
    // Global Live status belongs to the requesting device, not to the host.
    const liveStatus =
      client && mode.state === 'disabled' && !paired && (sessionMode() === 'live' || selectedGlobal)
        ? yield* globalRequest(undefined, undefined, undefined, client)
        : undefined;
    const ownershipConflict = client ? yield* voiceIo(() => broker.conflictFor(client)) : undefined;
    return {
      ...(ownershipConflict ? { ownershipConflict } : {}),
      state: paired
        ? 'active'
        : liveStatus
          ? liveStatus.state
          : startup && mode.state === 'disabled'
            ? ('starting' as const)
            : mode.state,
      // The running mode, or this session's pick while idle.
      mode:
        paired || (liveStatus && liveStatus.state !== 'disabled')
          ? 'live'
          : mode.state !== 'disabled'
            ? mode.selectedMode
            : sessionMode(),
      manual: manual.state,
      muted: idleMuted || (liveStatus ? liveStatus.muted : mode.microphoneMuted),
      ...((liveStatus?.error ?? mode.activationError) ? { error: liveStatus?.error ?? mode.activationError } : {}),
    };
  });
  /** Report a failed start or switch. Nothing restarts; the pick falls back to what last ran. */
  const startFailed = (error: unknown) => {
    if (!idleMuted) picked = lastRun;
    reportFailure(error);
  };
  /** The voice running in this session, if any. */
  const runningHere = Effect.fnUntraced(function* (client?: PoClientMetadata) {
    if (startup) return { mode: 'legacy' as const, muted: false };
    if (mode.state !== 'disabled') return { mode: mode.selectedMode, muted: mode.microphoneMuted };
    if (!requestApi || !client) return undefined;
    const hub = yield* globalRequest(undefined, undefined, undefined, client);
    return hub.state !== 'disabled' && hub.activeSessionId === execution.sessionId
      ? { mode: 'live' as const, muted: hub.muted }
      : undefined;
  });
  const emitVoiceLive = (
    event: 'voice.live.preflight' | 'voice.live.mode.requested',
    attributes: Record<string, string | number | boolean>,
  ) => recordVoiceEvent(sessionTelemetry, event, { owner: 'voiceServer', ...attributes });
  /** Refuse a start before anything stops, so a refusal leaves the running voice alone. */
  const preflight = Effect.fnUntraced(function* (target: VoiceMode, client?: PoClientMetadata) {
    const startedAt = clock.now();
    const recordPreflight = (ok: boolean, reason?: string) =>
      emitVoiceLive('voice.live.preflight', {
        mode: target,
        ok,
        duration_ms: Math.max(0, clock.now() - startedAt),
        ...(reason ? { reason } : {}),
      });
    if (manual.state !== 'idle') {
      recordPreflight(false, 'manual_busy');
      return yield* Effect.fail(new VoiceControlError({ message: 'Finish manual dictation before starting voice.' }));
    }
    if (target === 'live' && !supportsLive) {
      recordPreflight(false, 'live_unavailable');
      return yield* Effect.fail(new VoiceControlError({ message: 'Live Voice is unavailable on this host.' }));
    }
    if (target === 'legacy') {
      const ready = () => {
        // Refused before the mode turns on, so a switch without Daily Work does not flick on and off.
        if (!config().autoCapture)
          throw new VoiceControlError({
            message:
              sessionMode() === 'live'
                ? 'Live starts from the window you talk in. Press Start Live in its Voice panel.'
                : 'Daily Work is not set up. Add voice.autoCapture to the host config.',
          });
      };
      yield* Effect.try({ try: ready, catch: voiceError }).pipe(
        Effect.tapError(() => Effect.sync(() => recordPreflight(false, 'config_error'))),
      );
    }
    if (target === 'legacy' && !requestApi) {
      recordPreflight(true);
      return;
    }
    // Global Live status is per device. A start with no device yet (the mode toggle) has no Live to collide with.
    const device = client ?? broker.clientMetadata;
    if (target !== 'live' && !device) {
      recordPreflight(true);
      return;
    }
    const hub = yield* globalRequest(undefined, undefined, undefined, device);
    if (target === 'live' && hub.signedIn === false) {
      recordPreflight(false, 'not_signed_in');
      return yield* Effect.fail(
        new VoiceControlError({ message: `Live needs your ChatGPT sign-in. ${liveSignInHint}` }),
      );
    }
    if (hub.state !== 'disabled' && hub.activeSessionId !== null && hub.activeSessionId !== execution.sessionId) {
      recordPreflight(false, 'active_other_session');
      return yield* Effect.fail(
        new VoiceControlError({
          message: `Live is talking in session ${hub.activeSessionId}. Route it here or end it there first.`,
        }),
      );
    }
    recordPreflight(true);
  });
  const stopDailyWork = Effect.fnUntraced(function* () {
    voiceGeneration += 1;
    nativeRuns.clear();
    clearStartup();
    ownership.cancelPending();
    yield* voiceIo(() => mode.deactivate(autoUi));
    yield* voiceIo(() => broker.releaseDevice());
    tools.setActive(false);
    yield* select(false);
    owner?.publish();
    // The heartbeat can still be waiting for an OS permission prompt.
    void bridge.synchronize().catch(reportFailure);
  });
  const stopLive = Effect.fnUntraced(function* (client?: PoClientMetadata) {
    yield* globalRequest('end', undefined, undefined, client);
    for (let attempt = 0; ; attempt += 1) {
      const hub = yield* globalRequest(undefined, undefined, undefined, client);
      if (hub.state === 'disabled') {
        // A Live that died without revoking leaves the route selected here; clear it so voice never locks.
        if (liveAgent.selectedRoute) yield* voiceIo(() => liveAgent.release());
        return;
      }
      if (attempt >= 50)
        return yield* Effect.fail(new VoiceControlError({ message: 'Live did not stop within 10 seconds.' }));
      yield* Effect.sleep(200);
    }
  });
  const stop = (running: VoiceMode, client?: PoClientMetadata) =>
    running === 'live' ? stopLive(client) : stopDailyWork();
  const start = Effect.fnUntraced(function* (
    target: VoiceMode,
    browser?: GlobalLiveControl['browser'],
    client?: PoClientMetadata,
    takeoverGeneration?: number,
  ) {
    if (replyLease) yield* voiceIo(stopReplies);
    if (target === 'live') {
      yield* globalRequest('activate', execution.sessionId, browser, client, takeoverGeneration);
      lastRun = 'live';
      idleMuted = false;
      return;
    }
    // Daily work starts through the hub; activateVoice records lastRun or reports the failure.
    // The hub can deliver the activation on a later heartbeat outside this
    // application scope. Commit the session selection before requesting it.
    if (host.context.session.settingsSwitch?.isApplying()) yield* select(true);
    const request = ownership.requestActivation();
    if (!request) return yield* Effect.fail(new VoiceControlError({ message: 'Voice is unavailable.' }));
    const source = yield* controlSource;
    const requester = yield* modeRequester;
    if (requester) broker.requestDevice(request.requestId, requester, source);
    const expire = (error: unknown) => {
      if (startup?.requestId !== request.requestId || !ownership.activationPending) return;
      clearStartup();
      ownership.cancelPending();
      startFailed(error);
      changed();
    };
    const timer = clock.setTimeout(
      () => expire(new VoiceControlError({ message: 'Voice ownership reservation expired.' })),
      90_000,
    );
    startup = { requestId: request.requestId, timer, source, cold: !broker.mediaRegistration };
    broker.onActivationRejected = (id, reason) => {
      if (id === request.requestId) expire(new VoiceControlError({ message: reason }));
    };
    owner?.publish();
    // Delivery and capture run on the bridge lifetime, not the switch worker.
    void bridge.synchronize().catch(expire);
  });
  /** Start `target`, stopping the other mode here first. Without a mode, a running voice is left alone. */
  const activate = Effect.fnUntraced(function* (
    requested?: VoiceMode,
    browser?: GlobalLiveControl['browser'],
    client?: PoClientMetadata,
    takeoverGeneration?: number,
  ) {
    const startedAt = clock.now();
    const target = requested ?? sessionMode();
    const running = yield* runningHere(client);
    if (running && (requested === undefined || running.mode === target)) {
      emitVoiceLive('voice.live.mode.requested', {
        action: 'activate',
        mode: target,
        ok: true,
        reason: 'running_same_mode',
        duration_ms: Math.max(0, clock.now() - startedAt),
      });
      return;
    }
    yield* preflight(target, client);
    if (running) yield* stop(running.mode, client);
    picked = target;
    yield* start(target, browser, client, takeoverGeneration);
    emitVoiceLive('voice.live.mode.requested', {
      action: 'activate',
      mode: target,
      ok: true,
      duration_ms: Math.max(0, clock.now() - startedAt),
    });
  });
  const switchMode = Effect.fnUntraced(function* (
    target: VoiceMode,
    browser?: GlobalLiveControl['browser'],
    client?: PoClientMetadata,
    takeoverGeneration?: number,
  ) {
    const startedAt = clock.now();
    const running = yield* runningHere(client);
    if (running?.mode === target) {
      emitVoiceLive('voice.live.mode.requested', {
        action: 'switchMode',
        mode: target,
        ok: true,
        reason: 'running_same_mode',
        duration_ms: Math.max(0, clock.now() - startedAt),
      });
      return;
    }
    yield* preflight(target, client);
    if ((!running && target !== 'live') || running?.muted || idleMuted) {
      // Muted lands idle on the target without opening the microphone.
      if (running) yield* stop(running.mode, client);
      idleMuted = running?.muted ?? idleMuted;
      picked = target;
      emitVoiceLive('voice.live.mode.requested', {
        action: 'switchMode',
        mode: target,
        ok: true,
        reason: 'idle_muted',
        duration_ms: Math.max(0, clock.now() - startedAt),
      });
      return;
    }
    if (running) yield* stop(running.mode, client);
    picked = target;
    yield* start(target, browser, client, takeoverGeneration);
    emitVoiceLive('voice.live.mode.requested', {
      action: 'switchMode',
      mode: target,
      ok: true,
      duration_ms: Math.max(0, clock.now() - startedAt),
    });
  });
  const controlEffect = Effect.fnUntraced(function* (
    action: string,
    input: Omit<Static<typeof voiceControlMethod.input>, 'action'>,
    client?: PoClientMetadata,
    authority?: PoHubMediaRegistration,
    correlatedSwitch = false,
  ) {
    host.assertActive();
    if (generationRetirement.signal.aborted)
      return yield* Effect.fail(new VoiceControlError({ message: 'Voice is retiring.' }));
    const role = speech?.roleSignal?.();
    if (role?.aborted) return yield* Effect.fail(new VoiceControlError({ message: 'Voice role changed.' }));
    const { target, revision, mode: requested, browser, takeoverGeneration } = input;
    if (!supportsLive && requested === 'live' && (action === 'activate' || action === 'switch'))
      return yield* Effect.fail(new VoiceControlError({ message: 'Live Voice is not supported on this host.' }));
    const device = transferDevice(input, revision);
    if (device && (action !== 'transfer' || !device.targetDeviceId))
      return yield* Effect.fail(new VoiceControlError({ message: 'deviceUnavailable' }));
    // Clients are checked at their boundary. The /mode command names none, and its browser attaches after activation.
    if (client) {
      const globalControl =
        ((action === 'activate' || action === 'switch') && (requested ?? sessionMode()) === 'live') ||
        (mode.state === 'disabled' && (sessionMode() === 'live' || liveAgent.selectedRoute !== undefined));
      const lease = broker.clientSignal;
      const conflict = yield* voiceIo(() => broker.conflictFor(client));
      if (role?.aborted || lease.aborted)
        return yield* Effect.fail(new VoiceControlError({ message: 'deviceUnavailable' }));
      yield* Effect.try({ try: () => assertSource(client, authority, takeoverGeneration), catch: voiceError });
      if (
        takeoverGeneration !== undefined &&
        (!conflict ||
          !globalControl ||
          conflict.owner.generation !== takeoverGeneration ||
          (action !== 'activate' && action !== 'switch'))
      )
        return yield* Effect.fail(new VoiceControlError({ message: 'deviceUnavailable' }));
      if (action === 'transfer' && !selectedMedia() && !broker.ownsClient(client, browser))
        return yield* Effect.fail(new VoiceControlError({ message: 'deviceUnavailable' }));
      if (conflict) {
        if (takeoverGeneration === undefined) {
          // A conflict is a status response for legacy clients, not a successful V2 runtime apply.
          if (correlatedSwitch)
            return yield* Effect.fail(new VoiceControlError({ message: 'Voice ownership conflict.', conflict }));
          return yield* readStatus(client);
        }
        // Reserve with CAS before touching the previous owner's running voice.
        yield* start('live', browser, client, takeoverGeneration);
        picked = 'live';
        return yield* readStatus(client);
      }
      if (action !== 'status' && action !== 'transfer' && !globalControl && !broker.ownsClient(client, browser))
        return yield* Effect.fail(
          new VoiceControlError({ message: 'Connect this instance media before controlling Voice.' }),
        );
    }
    if (action === 'manual') {
      if (startup || mode.state !== 'disabled')
        return yield* Effect.fail(new VoiceControlError({ message: 'Stop autonomous voice before manual dictation.' }));
      // Manual capture also needs the browser attached, without activating autonomous capture.
      yield* voiceIo(() => manual.toggle(manualUi, authority));
    } else if (action === 'unmute' && idleMuted) {
      yield* activate(sessionMode(), browser, client, takeoverGeneration);
    } else if (action === 'activate' && idleMuted) {
      return yield* Effect.fail(new VoiceControlError({ message: 'Unmute Voice to start capture.' }));
    } else if (action === 'activate')
      yield* activate(requested, browser, client, takeoverGeneration).pipe(
        Effect.tapError((error) => Effect.sync(() => startFailed(error))),
      );
    else if (action === 'switch') {
      if (requested === undefined)
        return yield* Effect.fail(new VoiceControlError({ message: 'Choose the voice mode to switch to.' }));
      yield* switchMode(requested, browser, client, takeoverGeneration).pipe(
        Effect.tapError((error) => Effect.sync(() => startFailed(error))),
      );
    } else if (mode.state === 'disabled' && (sessionMode() === 'live' || liveAgent.selectedRoute)) {
      if (liveAgent.selectedRoute && !liveAgent.nativeTransferAllowed && action !== 'status')
        return yield* Effect.fail(
          new VoiceControlError({ message: 'This agent is paired to another host. Use the owner browser controls.' }),
        );
      if (action === 'deactivate') yield* stopLive(client);
      else if (action === 'mute' || action === 'unmute' || action === 'interrupt')
        yield* globalRequest(action, undefined, undefined, client);
      else if (action === 'cancelTransfer') {
        if (!client || !authority || !selectedMedia() || !input.transferId)
          return yield* Effect.fail(new VoiceControlError({ message: 'staleTransfer' }));
        yield* globalRequest(action, execution.sessionId, undefined, client, undefined, input.transferId);
      } else if (action === 'transfer') {
        if (!target || !revision) return yield* Effect.fail(new VoiceControlError({ message: 'staleCatalog' }));
        if (!client) return yield* Effect.fail(new VoiceControlError({ message: 'deviceUnavailable' }));
        const outcome = yield* transferGlobal(target, revision, device);
        if ('details' in outcome && outcome.details && 'error' in outcome.details)
          return yield* Effect.fail(new VoiceControlError({ message: outcome.details.error.message }));
      } else if (action !== 'status')
        return yield* Effect.fail(new VoiceControlError({ message: `Unknown voice action: ${action}` }));
    } else if (action === 'cancelTransfer' || action === 'moveNow') {
      const id = input.transferId;
      if (!authority || !broker.mediaRegistration || !client || !id || !ownership.waiting(id))
        return yield* Effect.fail(new VoiceControlError({ message: 'staleTransfer' }));
      if (action === 'cancelTransfer') ownership.cancelTransfer(id);
      else {
        // Supersede only the current narration obligations. Tools keep their original signals.
        for (const run of sourceRuns()) run.supersededFor = id;
      }
      yield* bridge.synchronizeEffect();
    } else if (action === 'deactivate') yield* stopDailyWork();
    else if (action === 'mute' || action === 'unmute') mode.setMicrophoneMuted(action === 'mute');
    else if (action === 'interrupt') mode.interruptSpeech();
    else if (action === 'transfer') {
      if (!target || !revision) return yield* Effect.fail(new VoiceControlError({ message: 'staleCatalog' }));
      const requested = yield* Effect.try({
        try: () => ownership.handoff(target, revision, device),
        catch: voiceError,
      });
      if (!requested) return yield* Effect.fail(new VoiceControlError({ message: 'staleCatalog' }));
      yield* bridge.synchronizeEffect();
    } else if (action !== 'status')
      return yield* Effect.fail(new VoiceControlError({ message: `Unknown voice action: ${action}` }));
    const result = yield* readStatus(client);
    if (action !== 'status' || !client || !authority || result.ownershipConflict) return result;
    const daily =
      !liveAgent.selectedRoute &&
      mode.state === 'active' &&
      broker.mediaRegistration &&
      broker.ownsClient(client, browser)
        ? ownership.snapshot(true)
        : undefined;
    const catalog = selectedMedia()
      ? liveAgent.selectedCatalog
      : daily?.catalogRevision
        ? { ...daily, revision: daily.catalogRevision }
        : undefined;
    if (!catalog) return result;
    yield* Effect.try({ try: () => assertSource(client, authority), catch: voiceError });
    return {
      ...result,
      catalog: {
        revision: catalog.revision,
        devices: [...(catalog.devices ?? [])],
        targets: catalog.targets.flatMap(({ sessionId, order, label }) =>
          sessionId ? [{ sessionId, order, label }] : [],
        ),
      },
    };
  });
  const outcomes = createVoiceSwitchOutcomes();
  const control = async (
    action: string,
    input: Parameters<typeof controlEffect>[1],
    client?: PoClientMetadata,
    authority?: PoHubMediaRegistration,
    ticket?: ReturnType<typeof outcomes.begin>,
  ) => {
    if (generationRetirement.signal.aborted) throw new VoiceControlError({ message: 'Voice is retiring.' });
    const { mode: requested, browser, takeoverGeneration } = input;
    const role = speech?.roleSignal?.();
    role?.throwIfAborted();
    if (resetting && (action === 'activate' || action === 'switch')) await resetting;
    if (client) assertSource(client, authority, takeoverGeneration);
    const lease = client && broker.clientSignal;
    const apply = () => {
      if (lease?.aborted) throw new VoiceControlError({ message: 'deviceUnavailable' });
      role?.throwIfAborted();
      return runControl(controlEffect(action, input, client, authority, ticket !== undefined), authority);
    };
    if (action === 'activate' || action === 'deactivate' || action === 'switch') {
      const target = requested ?? sessionMode();
      const enable = action !== 'deactivate' && target === 'legacy';
      if (action !== 'switch' || !enable || mode.state !== 'disabled' || liveAgent.selectedRoute) {
        const admission = requestModeSwitch(
          host,
          PO_VOICE_AUTO_MODE_ID,
          enable,
          apply,
          async () => {
            if (closed) throw new VoiceControlError({ message: 'Voice is unavailable.' });
            if (client) assertSource(client, authority, takeoverGeneration);
            if (client && (enable || action === 'deactivate') && !broker.ownsClient(client, browser))
              throw new VoiceControlError({ message: 'Connect this instance media before controlling Voice.' });
            if (enable) await runControl(preflight(target, client), authority);
          },
          undefined,
          ticket?.requestId,
          { key: 'runtime:voice', alwaysApply: true },
        );
        if (admission) {
          const accepted = await admission;
          ticket?.observe(accepted, () => host.context.session?.settingsSwitch?.outcomeDetail?.(ticket.requestId));
          if (accepted.status === 'unchanged' && !accepted.collapsed) {
            const result = await apply();
            ticket?.complete();
            return result;
          }
          return { ...(await status(client, authority)), status: 'accepted' as const, id: accepted.id };
        }
      }
    }
    const result = await apply();
    ticket?.complete();
    return result;
  };
  const status = (client?: PoClientMetadata, source?: PoHubMediaRegistration) => runControl(readStatus(client), source);
  const negotiatedStatus = () => ({
    capabilities: { ...voiceControlCapabilities, releaseRecovery: !!mediaRelease },
    obligations: (mediaRelease?.status(execution.sessionId) ?? []).map(({ retirementGeneration, obligations }) => ({
      retirementGeneration,
      obligations: [...obligations],
    })),
    outputSuppressed: mode.selectedMode === 'live' ? live.outputSuppressed : legacy.outputSuppressed,
  });
  const controlV2 = async (
    input: Static<typeof voiceControlV2Method.input>,
    client?: PoClientMetadata,
    source?: PoHubMediaRegistration,
  ): Promise<Static<typeof voiceControlV2Method.output>> => {
    host.assertActive();
    if (
      !client?.instanceId ||
      !source ||
      source.instanceId !== client.instanceId ||
      source.logicalDeviceId !== client.deviceId
    )
      throw new VoiceControlError({ message: 'deviceUnavailable' });
    if ('obligation' in input) {
      if (!mediaRelease || input.action !== 'recoverRelease')
        throw new VoiceControlError({ message: 'Release recovery unavailable.' });
      const ownerAuthorized = (await source.authorizeSessionOwner?.()) === true;
      host.assertActive();
      if (input.confirmLocalReset && (!ownerAuthorized || input.obligation !== 'device'))
        throw new VoiceControlError({ message: 'Local reset requires session ownership.' });
      const recovered = await mediaRelease.recover({
        sessionId: execution.sessionId,
        retirementGeneration: input.retirementGeneration,
        obligation: input.obligation,
        provenance: source,
        ownerAuthorized,
        confirmLocalReset: input.confirmLocalReset,
        acquisitionToken: input.acquisitionToken,
        hardwareReleased: input.hardwareReleased,
        peerClosed: input.peerClosed,
        teardownError: input.teardownError,
      });
      host.assertActive();
      if (!recovered) throw new VoiceControlError({ message: 'Release remains unconfirmed.' });
      return { ...(await status(client, source)), ...negotiatedStatus() };
    }
    assertSource(client, source, 'takeoverGeneration' in input ? input.takeoverGeneration : undefined);
    const globalOutput = (silent?: boolean) =>
      runControl(
        globalRequest(undefined, undefined, undefined, client, undefined, undefined, {
          sessionId: execution.sessionId,
          silent,
        }),
        source,
      );
    const globalSelected = () => mode.state === 'disabled' && !!selectedMedia();
    const negotiated = async () =>
      globalSelected()
        ? { ...negotiatedStatus(), outputSuppressed: (await globalOutput()).outputSuppressed === true }
        : negotiatedStatus();
    if (input.action === 'outcome')
      return {
        ...(await status(client, source)),
        ...(await negotiated()),
        ...outcomes.lookup(source, input.requestId),
      };
    if (input.action === 'silenceOutput' || input.action === 'unsilenceOutput') {
      const silent = input.action === 'silenceOutput';
      if (globalSelected()) await globalOutput(silent);
      else {
        if (!broker.ownsClient(client) || (await broker.conflictFor(client)))
          throw new VoiceControlError({ message: 'deviceUnavailable' });
        assertSource(client, source);
        await (mode.selectedMode === 'live' ? live : legacy).setOutputSuppressed(silent);
      }
      return { ...(await status(client, source)), ...(await negotiated()) };
    }
    const ticket =
      input.action === 'activate' || input.action === 'deactivate' || input.action === 'switch'
        ? outcomes.begin(source, 'requestId' in input ? input.requestId : crypto.randomUUID())
        : undefined;
    try {
      return {
        ...(await control(
          input.action,
          { ...input, mode: 'mode' in input ? input.mode : undefined },
          client,
          source,
          ticket,
        )),
        ...(await negotiated()),
        ...ticket?.snapshot(),
      };
    } catch (error) {
      ticket?.fail();
      if (!(error instanceof Error && 'conflict' in error)) throw error;
      return {
        ...(await status(client, source)),
        ownershipConflict: error.conflict as import('../../types/clientMedia').VoiceOwnershipConflict,
        ...negotiatedStatus(),
        ...ticket?.snapshot(),
      };
    }
  };
  const voiceEnabled = () =>
    startup !== undefined || mode.state !== 'disabled' || liveAgent.selectedRoute !== undefined;
  owner = defineMode<void>({
    descriptor: {
      source: SOURCE,
      id: PO_VOICE_AUTO_MODE_ID,
      label: 'Voice',
      labelKey: 'mode.voice.voice',
      description: 'Browser voice capture and server transcription.',
      descriptionKey: 'mode.voice.browserVoiceCaptureAndServerTranscription',
      order: 30,
      actions: [
        {
          id: 'speak-replies',
          label: 'Speak replies',
          description: 'Read final answers aloud.',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'mute-replies',
          label: 'Mute replies',
          description: 'Stop reading answers aloud.',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'fast-on',
          label: 'Turn on Fast computer use',
          description: 'Let a faster model use this Mac while you talk.',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'fast-off',
          label: 'Turn off Fast computer use',
          description: 'Send spoken requests to the main session again.',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'activate',
          label: 'Autonomous voice',
          labelKey: 'mode.voice.autonomousVoice',
          description: 'Start continuous browser capture.',
          descriptionKey: 'mode.voice.startContinuousBrowserCapture',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'deactivate',
          label: 'Stop autonomous voice',
          labelKey: 'mode.voice.stopAutonomousVoice',
          description: 'Stop capture and narration.',
          descriptionKey: 'mode.voice.stopCaptureAndNarration',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'transfer',
          label: 'Transfer voice',
          description: 'Transfer to an eligible session and optional device.',
          contexts: ['headless'],
          parameters: [
            { name: 'target', label: 'Session number', kind: 'number', required: true, integer: true, minimum: 1 },
            { name: 'revision', label: 'Catalog revision', kind: 'string', required: true },
            { name: 'targetDeviceId', label: 'Device ID', kind: 'string', required: false },
            { name: 'deviceCatalogRevision', label: 'Device catalog revision', kind: 'string', required: false },
            { name: 'registrationId', label: 'Registration ID', kind: 'string', required: false },
          ],
        },
      ],
    },
    state: () => {
      const waiting = mode.state === 'disabled' && startup !== undefined;
      const enabled = voiceEnabled();
      return {
        activation:
          waiting || mode.state === 'starting'
            ? 'activating'
            : liveAgent.selectedRoute
              ? 'active'
              : mode.state === 'disabled'
                ? 'inactive'
                : mode.state === 'active'
                  ? 'active'
                  : 'deactivating',
        condition: waiting ? 'queued' : mode.activationError ? 'failed' : 'ready',
        detail: waiting
          ? 'Waiting for microphone'
          : (mode.activationError ?? (mode.state === 'disabled' ? '' : mode.state)),
        actions: [
          { id: 'speak-replies', enabled: !replyLease && !enabled },
          { id: 'mute-replies', enabled: repliesActive() },
          { id: 'fast-on', enabled: false },
          { id: 'fast-off', enabled: fast.enabled },
          { id: 'activate', enabled: !enabled },
          { id: 'transfer', enabled: mode.state === 'active' || liveAgent.nativeTransferAllowed },
          { id: 'deactivate', enabled: enabled || voiceSelected() },
        ],
      };
    },
    async handleAction(_runtime, action, args, context) {
      if (resetting && action === 'activate') await resetting;
      context.signal.throwIfAborted();
      // Legacy clients cannot convey authenticated interactive owner consent here.
      if (action === 'fast-on') throw new Error('Update Voice before turning on Fast computer use.');
      if (action === 'fast-off') {
        await fast.turnOff();
        owner?.publish();
        return;
      }
      assertSource(context.clientMetadata, context.mediaRegistration);
      if (action === 'mute-replies') return stopReplies();
      if (action === 'speak-replies') {
        host.assertActive();
        const client = context.clientMetadata;
        const lease = broker.clientSignal;
        if (closed || lease.aborted || !client || !broker.ownsClient(client) || !broker.readiness().playback)
          throw new VoiceControlError({ message: 'Turn on spoken replies from the composer menu in this session.' });
        if (
          requestApi &&
          (await runControl(globalRequest(undefined, undefined, undefined, client), context.mediaRegistration))
            .state !== 'disabled'
        )
          throw new VoiceControlError({ message: 'End Live before enabling spoken replies.' });
        if (replyLease || startup || mode.state !== 'disabled' || liveAgent.selectedRoute || broker.realtimeActive)
          throw new VoiceControlError({ message: 'Stop active Voice before enabling spoken replies.' });
        context.signal.throwIfAborted();
        lease.throwIfAborted();
        const output = config(true);
        const narrationModel = await modelClient(output.autoCapture?.model);
        // Choosing a model can wait on the catalog, so the device is checked again before replies start.
        host.assertActive();
        context.signal.throwIfAborted();
        lease.throwIfAborted();
        if (closed || replyLease || startup || mode.state !== 'disabled' || liveAgent.selectedRoute)
          throw new VoiceControlError({ message: 'Stop active Voice before enabling spoken replies.' });
        legacy.enableReplies(new VoiceTurnFallbackNarrator(narrationModel, {}, sessionTelemetry), output);
        voiceGeneration += 1;
        replyLease = lease;
        lease.addEventListener('abort', revokeReplies, { once: true });
        owner?.publish();
        return;
      }
      if (action === 'transfer') {
        if (!Check(voiceTransferInput, args) || !context.clientMetadata?.instanceId)
          throw new VoiceControlError({ message: 'Invalid voice transfer request.' });
        const status = await control(action, args, context.clientMetadata, context.mediaRegistration);
        if ('ownershipConflict' in status && status.ownershipConflict)
          throw new VoiceControlError({ message: 'deviceUnavailable' });
        return { message: 'Voice handoff requested.' };
      }
      // Live needs the requesting browser's identity, which a mode command lacks; it starts from the Voice picker.
      // The sending device, when known, is the one the hub wakes to attach media for daily work.
      // Recorder failure can retire capture before its selection change commits. A queued
      // cleanup must only remove that selection, never stop a subsequent activation.
      const cleanupOnly = action === 'deactivate' && !voiceEnabled() && voiceSelected();
      const apply = async () => {
        assertSource(context.clientMetadata, context.mediaRegistration);
        if (cleanupOnly) {
          host.assertActive();
          if (voiceEnabled()) throw new VoiceControlError({ message: 'Voice target changed.' });
          await run(select(false));
          return;
        }
        await runControl(
          controlEffect(
            action,
            action === 'activate' ? { mode: 'legacy' } : {},
            // Live belongs to a window, so ending it must name the one that asked.
            action === 'deactivate' && liveAgent.selectedRoute ? context.clientMetadata : undefined,
          ).pipe(Effect.provideService(modeRequester, context.clientMetadata)),
          context.mediaRegistration,
        );
      };
      const admission = requestModeSwitch(
        host,
        PO_VOICE_AUTO_MODE_ID,
        action === 'activate',
        apply,
        async () => {
          if (closed) throw new VoiceControlError({ message: 'Voice is unavailable.' });
          if (action === 'activate') await runControl(preflight('legacy'), context.mediaRegistration);
        },
        undefined,
        undefined,
        { key: 'runtime:voice', alwaysApply: true },
      );
      if (admission) {
        const accepted = await admission;
        if (accepted.status !== 'unchanged' || accepted.collapsed) return { switchId: accepted.id };
      }
      await apply();
      return {
        message:
          action === 'activate'
            ? t('voice.mode.activateRequested', 'Voice activate requested.')
            : t('voice.mode.deactivateRequested', 'Voice deactivate requested.'),
      };
    },
  }).createOwner(undefined);
  const VOICE_TOOL_MODEL_MAX_CHARS = 32_768;
  const result = (value: unknown, context?: ToolOutputContext) => {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (!forModel(context)) {
      return { content: [{ type: 'text' as const, text: raw }] };
    }
    const bounded = trimToolText({ text: raw, maxChars: VOICE_TOOL_MODEL_MAX_CHARS, retain: 'head-tail' });
    return {
      content: [{ type: 'text' as const, text: bounded.text }],
      ...(bounded.truncated
        ? { details: { truncated: true, omittedBytes: bounded.omittedBytes, omittedLines: bounded.omittedLines } }
        : {}),
    };
  };
  /**
   * A voice capability the user switched off refuses the call.
   *
   * Registration gating is not containment: these tools are registered for the
   * whole session and their condition tracks the mode selection, not the
   * controller. Mirrors the Pi-side refusal in services/narrationTool.
   */
  const refusal = (code: VoiceToolErrorCode, message: string, text = message) => ({
    content: [{ type: 'text' as const, text }],
    details: { outcome: 'failed', error: { code, message, retryable: true } },
    isError: true,
  });
  /** Read this at call time. The host copies tool descriptions once, so the model can hold an old list. */
  const transferChoices = () => {
    const snapshot = liveAgent.selectedCatalog ?? ownership.snapshot();
    const targets = snapshot.targets.map((target) => `${String(target.order)}. ${target.label}`).join('\n');
    const endpoints = snapshot.devices?.length
      ? '\nOptional targetDeviceId = logicalDeviceId. Copy deviceCatalogRevision and include registrationId for duplicate devices. Authorized endpoints: ' +
        JSON.stringify(snapshot.devices)
      : '';
    return {
      revision: ('revision' in snapshot ? snapshot.revision : snapshot.catalogRevision) ?? '(unavailable)',
      available: targets !== '',
      text: `${targets || '(no eligible targets)'}${endpoints}`,
    };
  };
  /** Refuse with the current list, so the model can retry by name instead of resending the same number. */
  const staleTransfer = (message: string) => {
    const { revision, available, text } = transferChoices();
    return refusal(
      VOICE_TOOL_ERROR_CODE.staleCatalog,
      message,
      available
        ? `Nothing moved. Numbers can change, so match the requested session by name, then retry with its number and catalog revision ${revision}.\n${text}`
        : 'Nothing moved. No other session can take Voice right now.',
    );
  };
  const voiceInactive = () => {
    if (closed) return refusal(VOICE_TOOL_ERROR_CODE.sessionShutdown, 'The Voice session is shutting down.');
    if (mode.state !== 'active') return refusal(VOICE_TOOL_ERROR_CODE.inactive, 'Autonomous Voice is not active.');
    return undefined;
  };
  const deviceRefusal = (error: unknown) => {
    if (error instanceof Error && error.message === 'staleCatalog') return staleTransfer(error.message);
    if (error instanceof Error && (error.message === 'ambiguousDevice' || error.message === 'deviceUnavailable'))
      return refusal(VOICE_TOOL_ERROR_CODE.invalidInput, error.message);
    throw error;
  };
  const transferGlobal = Effect.fnUntraced(
    function* (target: number, revision: string, device?: VoiceDeviceSelection) {
      if (closed) return refusal(VOICE_TOOL_ERROR_CODE.sessionShutdown, 'The Voice session is shutting down.');
      const route = liveAgent.selectedRoute;
      const catalog = liveAgent.selectedCatalog;
      if (!route || !catalog)
        return refusal(VOICE_TOOL_ERROR_CODE.inactive, 'This Pi agent no longer owns global Live Voice.');
      if (!liveAgent.nativeTransferAllowed)
        return refusal(VOICE_TOOL_ERROR_CODE.inactive, 'Use the owner browser controls to transfer a paired Pi agent.');
      if (
        !Number.isSafeInteger(target) ||
        target < 1 ||
        revision !== catalog.revision ||
        !catalog.targets.some((item) => item.order === target)
      )
        return staleTransfer('Choose a target from the current Live Voice catalog.');
      if (device) {
        const invalid = yield* Effect.try({
          try: () => {
            resolveVoiceDevice(catalog.devices ?? [], device, revision);
          },
          catch: voiceError,
        }).pipe(Effect.catch((error) => Effect.succeed(deviceRefusal(error))));
        if (invalid) return invalid;
      }
      if (!requestApi || !hubToken)
        return refusal(VOICE_TOOL_ERROR_CODE.hostUnavailable, 'The global Live Voice host is unavailable.');
      if (!route.mediaRegistration || !route.client)
        return refusal(VOICE_TOOL_ERROR_CODE.invalidInput, 'deviceUnavailable');
      const incoming = yield* controlSource;
      if (incoming) yield* Effect.try({ try: () => assertSource(route.client, incoming), catch: voiceError });
      const transport = mediaTransport(route.mediaRegistration);
      const response = yield* voiceIo(() =>
        requestApi(
          { scope: 'host' },
          'voice',
          new Request('http://voice.internal/live/native-transfer', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${hubToken}`,
              ...(route.client ? { [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata(route.client) } : {}),
            },
            body: JSON.stringify({
              sourceSessionId: execution.sessionId,
              activationId: route.activationId,
              routeGeneration: route.routeGeneration,
              sessionIncarnation: route.sessionIncarnation,
              ordinal: target,
              catalogRevision: revision,
              ...device,
            }),
          }),
          transport,
        ),
      );
      if (!response.ok) {
        const conflict = response.status === 409;
        if (device && !conflict && response.status < 500)
          return refusal(
            VOICE_TOOL_ERROR_CODE.invalidInput,
            response.status === 400 ? 'ambiguousDevice' : 'deviceUnavailable',
          );
        const failure: unknown = yield* voiceIo(() => response.json()).pipe(Effect.orElseSucceed(() => undefined));
        const message =
          typeof failure === 'object' && failure !== null && 'error' in failure && typeof failure.error === 'string'
            ? failure.error
            : `Global Live Voice returned HTTP ${String(response.status)}.`;
        // The host refused the list this session still holds, or its route. Resending that list cannot help.
        if (conflict)
          return refusal(
            VOICE_TOOL_ERROR_CODE.staleCatalog,
            device ? 'staleCatalog' : message,
            `${message} Nothing moved. Retry only once network.list({ voice: true }) shows a different revision.`,
          );
        return refusal(VOICE_TOOL_ERROR_CODE.hostUnavailable, message);
      }
      return result('Voice handoff requested. The server switches agent routes without waiting for this turn.');
    },
    Effect.catch(() =>
      Effect.succeed(
        refusal(
          VOICE_TOOL_ERROR_CODE.hostUnavailable,
          'Voice handoff status is uncertain. Check Live Voice before retrying.',
        ),
      ),
    ),
  );
  let retiring: Promise<void> | undefined;
  const retire = () => {
    if (retiring) return retiring;
    retiring = broker.retire();
    generationRetirement.abort();
    dictation.close();
    clearStartup();
    bridge.stop();
    return retiring;
  };
  let closingPromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closed = true;
    closingPromise = Promise.resolve().then(disposeVoice);
    generationRetirement.abort();
    dictation.close();
    return closingPromise;
  };
  const disposeVoice = async () => {
    receipts.close();
    clearStartup();
    sessionLifetime.abort();
    bridge.stop();
    await runCleanups(
      [
        // Isolated here so a failed badge update cannot skip media cleanup.
        syncVoicePresence,
        stopReplies,
        () => fast.close(),
        () => liveAgent.close(),
        () => history.flush(),
        () => {
          voiceGeneration += 1;
        },
        () => ownership.cancelPending(),
        () => nativeRuns.clear(),
        () => {
          const registrations = toolRegistrations.splice(0);
          return runCleanups(
            registrations.map((registration) => () => registration.dispose()),
            'Voice tools cleanup failed.',
          );
        },
        unregister,
        () => tools.dispose(),
        () => registry.dispose(),
        () =>
          runCleanups([() => mode.shutdown(autoUi), () => manual.shutdown(manualUi)], 'Voice media shutdown failed.'),
        () => broker.close(),
        () => execution.client.setStatus('po-voice', undefined),
      ],
      'Voice cleanup failed.',
    );
  };
  const attachLive = (scope: VoiceServerScope, router: ReturnType<typeof createLiveSessionRouter>) =>
    // The host-wide Live companion calls this session's agent in-process while it is attached.
    scope.follow(VOICE_LIVE_CONTRACT, (companion) => {
      const lifetime = new AbortController();
      const detach = companion.attach(execution.sessionId, {
        get desktop() {
          return router.desktop();
        },
        liveContext(route) {
          const current = liveAgent.selectedRoute;
          if (
            lifetime.signal.aborted ||
            !current ||
            current.sessionIncarnation !== route.sessionIncarnation ||
            current.activationId !== route.activationId ||
            current.routeGeneration !== route.generation
          )
            return undefined;
          const { sessionIncarnation, activationId, generation } = route;
          return fast.liveContext(() => {
            const selected = liveAgent.selectedRoute;
            return (
              !closed &&
              !lifetime.signal.aborted &&
              !!selected &&
              selected.sessionIncarnation === sessionIncarnation &&
              selected.activationId === activationId &&
              selected.routeGeneration === generation
            );
          });
        },
        liveContextSent: (value) => fast.liveContextSent(value),
        setLiveContext(value) {
          if (!lifetime.signal.aborted) router.setLiveContext(value);
        },
        planLive: (input, signal) => router.planLive(input, AbortSignal.any([signal, lifetime.signal])),
        holdFast: () => {
          if (!lifetime.signal.aborted) fast.hold();
        },
        hearing: (from, text) => {
          if (lifetime.signal.aborted) return;
          liveAgent.callHasWords();
          fast.hearing(from, text);
        },
        heard: (text) => {
          if (!lifetime.signal.aborted) fast.hearPerson(text);
        },
        liveSpoke: (text) => {
          if (!lifetime.signal.aborted) fast.hearLive(text);
        },
        liveAsks: (text) => !lifetime.signal.aborted && fast.liveAsks(text),
        liveRepeats: () => {
          if (!lifetime.signal.aborted) fast.askedAgain();
        },
        speechBegan: () => {
          if (!lifetime.signal.aborted) fast.prepare();
        },
        prepareLive: (input) => (lifetime.signal.aborted ? Promise.resolve() : router.prepareLive(input)),
        scrollLive: (input, signal) => router.scrollLive(input, AbortSignal.any([signal, lifetime.signal])),
        proposeLive: (input, signal) => router.proposeLive(input, AbortSignal.any([signal, lifetime.signal])),
        handle: (request, media) => liveAgent.handle(request, media),
        get onResult() {
          return liveAgent.onResult;
        },
        set onResult(callback) {
          liveAgent.onResult = callback;
        },
        async narrate(text, deviceId, signal) {
          const request = createNarrationRequest(text);
          const admitted = AbortSignal.any([signal, lifetime.signal]);
          if (
            !request ||
            admitted.aborted ||
            closed ||
            mode.selectedMode !== 'legacy' ||
            mode.state !== 'active' ||
            broker.owner?.deviceId !== deviceId
          )
            return;
          await mode.narrateExternal(request.text, admitted);
        },
      });
      return () => {
        lifetime.abort();
        router.setLiveContext(undefined);
        detach();
      };
    });
  const networkCatalog: network.NetworkVoiceCatalog = {
    read() {
      if (closed || generationRetirement.signal.aborted || speech?.roleSignal?.().aborted) return [];
      const live = liveAgent.selectedRoute;
      if (live ? !selectedMedia() : mode.state !== 'active' || !broker.mediaRegistration) return [];
      const catalog = live ? liveAgent.selectedCatalog : ownership.transferCatalog();
      if (!catalog?.revision) return [];
      return catalog.targets.flatMap(({ sessionId, label, order }) => {
        if (!sessionId || sessionId === execution.sessionId) return [];
        // Older sessions and cold peer references can use a routing ID as the label.
        const name =
          !label.trim() ||
          label === 'Voice session' ||
          label === sessionId.slice(0, 80) ||
          (sessionId.startsWith('peer/') && label === sessionId.slice(5, 85))
            ? 'Voice session ' + String(order)
            : label;
        return [{ name, target: order, revision: catalog.revision }];
      });
    },
  };
  const mount = (scope: VoiceServerScope) =>
    Effect.gen(function* () {
      context = yield* Effect.context<never>();
      mountedScope = scope;
      const guidance = host.registerResource({
        kind: 'context',
        name: 'po-voice-reply',
        requestTail: true,
        async read() {
          if (closed) return '';
          const guidance = liveAgent.selectedRoute
            ? voiceReplyGuidance('live', fast.ready)
            : mode.state === 'active'
              ? voiceReplyGuidance(mode.selectedMode)
              : voiceReplyGuidance(repliesActive() ? 'replies' : undefined);
          const prior = await history.background('main', '');
          return closed
            ? ''
            : [guidance, fast.ready ? BESIDE_FAST_GUIDANCE : '', prior, fast.notesText()].filter(Boolean).join('\n');
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => guidance.dispose()));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (mountedScope === scope) mountedScope = undefined;
        }),
      );
      const stopVoiceNamespace = scope.follow(PO_CODEMODE_CONTRACT, (service) => {
        codemode = service;
        syncVoiceNamespace(liveAgent.selectedRoute !== undefined || mode.state === 'active');
        return () => {
          if (codemode !== service) return;
          syncVoiceNamespace(false);
          codemode = undefined;
        };
      });
      yield* Effect.addFinalizer(() => Effect.sync(stopVoiceNamespace));
      // A package reload replaces this session and would cut the call. The host waits for the end of it.
      const stopLiveCall = scope.follow(PO_BACKGROUND_WORK_CONTRACT, (service) => {
        const handle = service.register({
          provider: PO_LIVE_CALL_WORK_PROVIDER,
          listActiveWork: () =>
            liveAgent.selectedRoute && !closed ? [{ id: 'live-call', sessionId: execution.sessionId }] : [],
        });
        liveCall = handle;
        return () => {
          handle.dispose();
          if (liveCall === handle) liveCall = undefined;
        };
      });
      yield* Effect.addFinalizer(() => Effect.sync(stopLiveCall));
      const stopFast = scope.follow(COMPUTER_CONTROL_CONTRACT, (service) => {
        // The host calls this outside any request, also when Voice was loaded by one.
        fast.runHere();
        const unsubscribe = service.subscribe(() => {
          fast.refresh();
          owner?.publish();
        });
        return () => {
          unsubscribe();
          fast.refresh();
        };
      });
      yield* Effect.addFinalizer(() => Effect.sync(stopFast));
      const stopModelPrompts = scope.follow(PO_MODEL_PROMPTS_CONTRACT, (service) =>
        service.register([VOICE_CORRECTION_PROMPT, VOICE_ADMISSION_PROMPT]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopModelPrompts));
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_VOICE_TOOLS_CONTRACT, registry)),
        (withdraw) => Effect.promise(withdraw),
      );
      // A rolling upgrade may still have the previous Network module loaded.
      if (network.PO_NETWORK_VOICE_CATALOG) {
        yield* Effect.acquireRelease(
          Effect.promise(() => scope.provide(network.PO_NETWORK_VOICE_CATALOG, networkCatalog)),
          (withdraw) => Effect.promise(withdraw),
        );
      }
      if (peerAgents && hubToken) {
        const unregisterPeer = registerVoicePeerAgent(peerAgents, execution.sessionId, liveAgent, hubToken);
        yield* Effect.addFinalizer(() => Effect.sync(unregisterPeer));
      }
      if (!supportsLive) return;
      const router = createLiveSessionRouter(scope, host, sessionLifetime.signal, (name, duration) => {
        void sessionTelemetry.recordEvent('voice.live.desktop.stage', { desktop_stage: name, duration_ms: duration });
      });
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(LIVE_ACTIVATION_CONTEXT_CONTRACT, router.service)),
        (withdraw) => Effect.promise(withdraw),
      );
      // A Live route outlives the HTTP request that opened it. Only send a wakeup across
      // that boundary. Read the current route and publish under a fresh session lease.
      const service = yield* Effect.serviceOption(PoInvocation);
      if (service._tag === 'Some') {
        const invocation = service.value;
        const lifetime = new AbortController();
        const signal = AbortSignal.any([
          sessionLifetime.signal,
          lifetime.signal,
          ...(invocation.background ? [invocation.background.signal] : []),
        ]);
        const updates = yield* Queue.bounded<Deferred.Deferred<void, VoiceBoundaryFailure>>(1);
        const execute = Effect.runPromiseWith(context);
        const publish = Effect.tryPromise({ try: publishRoute, catch: voiceBoundaryFailure });
        const runExit = Effect.runPromiseExitWith(context);
        const dispatch = Effect.tryPromise({
          try: () => invocation.runExit(publish, { signal }),
          catch: voiceBoundaryFailure,
        }).pipe(Effect.flatten);
        const consume = Effect.promise(async () => {
          // Resume in the mount's async context, never in the notifying media callback.
          if (invocation.background && (await runExit(invocation.background.ready, { signal }))._tag === 'Failure')
            return;
          while (!signal.aborted) {
            const update = await runExit(Queue.take(updates), { signal });
            if (update._tag === 'Failure') return;
            Deferred.doneUnsafe(update.value, await runExit(dispatch, { signal }));
          }
        });
        // A failed readiness gate or interrupted consumer must also release queued producers.
        yield* Effect.forkScoped(consume.pipe(Effect.ensuring(Effect.sync(() => lifetime.abort()))));
        const request = Effect.gen(function* () {
          const done = yield* Deferred.make<void, VoiceBoundaryFailure>();
          yield* Queue.offer(updates, done);
          yield* Deferred.await(done);
        });
        notifyRoute = () => execute(request, { signal }).catch(rethrowVoiceCause);
      }
      const stopLive = attachLive(scope, router);
      yield* Effect.addFinalizer(() => Effect.sync(stopLive));
    });
  const exposedTools: import('@agimon-ai/po-core/headless').PoHeadlessTool[] = [
    {
      when,
      name: 'describe_voice_tools',
      effect: 'read',
      description: 'Describe available voice capabilities.',
      parameters: VoiceToolDescribeInputSchema,
      async execute(_id: string, input: unknown, signal, _update, context) {
        signal?.throwIfAborted();
        tools.setActive(mode.state === 'active');
        return result(tools.describe(input as VoiceToolDescribeInput), context);
      },
    },
    {
      when,
      name: 'use_voice_tools',
      effect: 'write',
      description: 'Invoke registered voice capabilities.',
      parameters: VoiceToolUseInputSchema,
      async execute(_id, input, signal, _update, context) {
        signal?.throwIfAborted();
        tools.setActive(mode.state === 'active');
        return result(await tools.useVoiceTools(input as VoiceToolUseInput, execution, { signal }), context);
      },
    },
    {
      when,
      name: 'narrate',
      effect: 'session',
      description:
        'Speak a complete outcome in at most 35 words, without markdown. Use phase update only for meaningful progress, and final (default) after all work. Keep technical details in chat. Do not repeat the speech in chat.',
      parameters: narrationInput,
      async execute(toolCallId, input, signal) {
        if (replyLease) return refusal(VOICE_TOOL_ERROR_CODE.inactive, 'Write the final reply in chat.');
        const refused = voiceInactive();
        if (refused) return refused;
        // Execute carries only the call id. Never guess between overlapping runs.
        const generation = voiceGeneration;
        const matchingRuns = () =>
          Array.from(nativeRuns.values()).filter(
            (run) => run.generation === generation && !run.replySignal && run.attempts.has(toolCallId),
          );
        // The harness queues extension hooks independently of tool execution.
        // Wait only for this call's start, then recheck ownership before speaking.
        if (!matchingRuns().length && !pendingStarts.has(toolCallId) && !signal?.aborted) {
          const started = Deferred.makeUnsafe<void>();
          const finish = () => {
            clock.clear(timer);
            signal?.removeEventListener('abort', finish);
            pendingStarts.delete(toolCallId);
            Deferred.doneUnsafe(started, Exit.void);
          };
          const timer = clock.setTimeout(finish, 1000);
          pendingStarts.set(toolCallId, finish);
          signal?.addEventListener('abort', finish, { once: true });
          await Effect.runPromiseWith(context)(Deferred.await(started));
        }
        const matches = matchingRuns();
        const attempt = matches.length === 1 ? matches[0]?.attempts.get(toolCallId) : undefined;
        if (
          !attempt ||
          attempt.claimed ||
          signal?.aborted ||
          generation !== voiceGeneration ||
          replyLease ||
          voiceInactive()
        )
          return refusal(VOICE_TOOL_ERROR_CODE.inactive, 'Write the answer in chat. This turn cannot narrate.');
        attempt.claimed = true;
        const request = Check(narrationInput, input) && createNarrationRequest(input.text);
        if (!request) return refusal(VOICE_TOOL_ERROR_CODE.invalidInput, 'Invalid narration.');
        attempt.phase = input.phase ?? 'final';
        if (attempt.phase === 'final') attempt.finalText = request.text;
        attempt.outcome = 'playing';
        const outcome = await mode.narrateAgent(request.text, signal);
        attempt.outcome = outcome;
        return result(outcome);
      },
    },
    {
      when,
      name: 'transfer_voice',
      effect: 'session',
      get description() {
        const { revision, text } = transferChoices();
        return `Transfer voice using catalog revision ${revision}. Use network.list({ voice: true }) to refresh. Only request a move on explicit user intent. A request is not a committed handoff.\n${text}`;
      },
      parameters: voiceTransferInput,
      async execute(_id: string, input: unknown, signal, _update, context) {
        signal?.throwIfAborted();
        if (!liveAgent.selectedRoute) {
          const refused = voiceInactive();
          if (refused) return refused;
        }
        if (!Check(voiceTransferInput, input))
          return refusal(VOICE_TOOL_ERROR_CODE.invalidInput, 'Invalid voice transfer request.');
        const device = transferDevice(input, input.revision);
        if (device && !device.targetDeviceId) return refusal(VOICE_TOOL_ERROR_CODE.invalidInput, 'deviceUnavailable');
        if (liveAgent.selectedRoute) return run(transferGlobal(input.target, input.revision, device));
        try {
          await control('transfer', input);
          return result('Voice handoff requested. Wait for commit before reporting success.', context);
        } catch (error) {
          return deviceRefusal(error);
        }
      },
    },
  ];
  return {
    // Routed once, outside activation-time registrations.
    tools: [
      ...exposedTools,
      {
        name: 'voice_status',
        effect: 'read',
        description: 'Check Voice mode, authorized device IDs, Live support and recovery without activation.',
        parameters: voiceStatusInput,
        async execute(_id, _input, signal, _update, context) {
          signal?.throwIfAborted();
          // The session broker and transfer catalogs may belong to another caller.
          const caller = parseVoiceMediaRegistration(context.mediaRegistration);
          const details = {
            activeMode: liveAgent.selectedRoute ? 'live' : mode.state === 'disabled' ? null : mode.selectedMode,
            deviceIds: caller ? [caller.logicalDeviceId] : [],
            supportsLive,
            recovery: 'help-how-to-voice',
          };
          return { ...result(details, context), details };
        },
      },
    ],
    ...createCueMethods(
      synthesizer,
      () => mountedScope?.resolve(PO_CONFIG_CONTRACT)?.getSnapshot(),
      sessionLifetime.signal,
      () =>
        !replyLease && mode.state === 'disabled' && manual.state === 'idle' && !liveAgent.selectedRoute && !broker.owner
          ? voiceGeneration
          : undefined,
    ),
    dictation,
    retire,
    fastSwitch: defineServerMethod(fastSwitchMethod, async (_, caller) => {
      if (caller.hostOwner !== true || (caller.interactiveChannel !== 'web' && caller.interactiveChannel !== 'phone'))
        throw new Error('Only the host owner can turn on Fast computer use here.');
      const route = liveAgent.selectedRoute;
      if (!route) throw new Error('Start a Live call first.');
      const signal = caller.signal ? AbortSignal.any([sessionLifetime.signal, caller.signal]) : sessionLifetime.signal;
      await fast.turnOn(signal, caller.interactiveChannel);
      signal.throwIfAborted();
      if (route.transactionId !== liveAgent.selectedRoute?.transactionId) throw new Error('The Live call ended.');
      return {};
    }),
    controlV2: defineServerMethod(voiceControlV2Method, (input, caller) =>
      controlV2(
        input,
        caller.client,
        caller.mediaRegistration?.hubConnectionId === caller.connectionId ? caller.mediaRegistration : undefined,
      ),
    ),
    methods: [
      defineServerMethod(voiceControlMethod, async (input, caller) => {
        if (!caller.client?.instanceId) throw new Error('Update this client before controlling Voice.');
        const media = selectedMedia() ?? broker.mediaRegistration;
        const source = media?.hubConnectionId === caller.connectionId ? media : undefined;
        try {
          return await control(input.action, input, caller.client, source);
        } catch (error) {
          if (error instanceof Error && 'conflict' in error)
            return {
              ...(await status(caller.client, source)),
              ownershipConflict: error.conflict as import('../../types/clientMedia').VoiceOwnershipConflict,
            };
          throw error;
        }
      }),
    ],
    api: [
      {
        basePath: VOICE_API_BASE_PATH,
        start: () => ({
          retire,
          async fetch(request, _member, transport) {
            if (generationRetirement.signal.aborted) return new Response(null, { status: 503 });
            const path = new URL(request.url).pathname;
            if (supportsLive && (path === '/live/agent' || path.startsWith('/live/agent/')))
              return liveAgent.fetch(request, voiceMediaRegistration(request, transport));
            const parsed = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
            if ((path === '/status' || path === '/control') && (parsed.status !== 'ok' || !parsed.metadata.instanceId))
              return Response.json({ error: 'Update this client before controlling Voice.' }, { status: 426 });
            const client = parsed.status === 'ok' ? parsed.metadata : undefined;
            if (request.method === 'GET' && path === '/status') {
              try {
                const source = voiceMediaRegistration(request, transport);
                assertSource(client, source);
                return Response.json({
                  ...(await status(client, source)),
                  ...negotiatedStatus(),
                  media: broker.readiness(),
                  readiness: await readiness(),
                });
              } catch (error) {
                return Response.json({ error: String(error) }, { status: 503 });
              }
            }
            if (request.method === 'POST' && path === '/control') {
              try {
                const body: unknown = await request.json();
                const version = request.headers.get('x-po-voice-control-version');
                if (version === '2') {
                  if (!Check(voiceControlV2Method.input, body)) throw new Error('Invalid voice control V2 request.');
                  return Response.json(await controlV2(body, client, voiceMediaRegistration(request, transport)));
                }
                if (version !== null && version !== '1')
                  return Response.json({ error: 'Unsupported Voice control version.' }, { status: 426 });
                if (!Check(voiceControlMethod.input, body)) throw new Error('Invalid voice control request.');
                const source = voiceMediaRegistration(request, transport);
                return Response.json(await control(body.action, body, client, source));
              } catch (error) {
                if (error instanceof Error && 'conflict' in error)
                  return Response.json({
                    ...(await status(client, voiceMediaRegistration(request, transport))),
                    ownershipConflict: error.conflict,
                  });
                return Response.json({ error: String(error) }, { status: 409 });
              }
            }
            return new Response(null, { status: 404 });
          },
          close() {},
        }),
      },
    ],
    mode: owner,
    start() {
      bridge.start();
      // Neither input nor output consent survives a restart. Serialize the selection changes.
      if (host.context.selection.state?.['mode']?.includes(PO_VOICE_REPLIES_MODE_ID))
        void run(select(false, PO_VOICE_REPLIES_MODE_ID))
          .catch((error: unknown) => notify(String(error), 'error'))
          .finally(changed);
      else changed();
    },
    mount,
    close,
    hooks: [
      {
        event: 'provider_request_observed',
        handle(event) {
          if (!closed && event.laneKind === 'main') fast.observeMainRequest(event.payload);
        },
      },
      {
        event: 'agent_start',
        handle(event) {
          liveAgent.onRunStart(event);
          const runId = runIdFrom(event);
          if (!runId || closed || nativeRuns.has(runId)) return;
          const outputOnly = repliesActive();
          if (!outputOnly && mode.state !== 'active') return;
          currentReply?.abort();
          currentReply = outputOnly ? new AbortController() : undefined;
          // A resumed native run has the same runId. Prompt composition is not a run start.
          nativeRuns.set(runId, {
            runId,
            generation: voiceGeneration,
            ...(currentReply ? { replySignal: currentReply.signal } : {}),
            narrationAttempted: false,
            obligationEpoch: 0,
            attempts: new Map(),
          });
        },
      },
      {
        // Speech reaches Fast through the call. This is the same for what the person types.
        event: 'person_input',
        handle(event) {
          // Only the owner of this Mac directs its screen. Other members still reach the main agent.
          const { text, hostOwner } = event as { text?: unknown; hostOwner?: unknown };
          if (!closed && hostOwner === true && typeof text === 'string') fast.typed(text, mainSaidAt);
        },
      },
      {
        event: 'message_update',
        handle(event) {
          liveAgent.onMessageUpdate(event);
        },
      },
      {
        event: 'message_end',
        handle(event) {
          if (!closed) liveAgent.onMessageEnd(event);
          // The native harness stamps committed typed and steered messages with the consuming run id.
          const run = nativeRuns.get(runIdFrom(event) ?? '');
          if (
            run &&
            run.generation === voiceGeneration &&
            (event as { message?: { role?: string } }).message?.role === 'user'
          )
            invalidateFinal(run);
        },
      },
      {
        event: 'turn_end',
        handle(event) {
          liveAgent.onTurnEnd(event);
          const { message: said } = event as {
            message?: { role?: string; content?: Array<{ type: string; text?: string }> };
          };
          if (said?.role === 'assistant' && said.content?.some((part) => part.type === 'text' && part.text?.trim()))
            mainSaidAt = Date.now();
          const run = nativeRuns.get(runIdFrom(event) ?? '');
          if (!run || run.generation !== voiceGeneration) return;
          const turn = event as {
            turnId?: string;
            message?: {
              role?: string;
              stopReason?: string;
              content?: Array<{ type: string; text?: string; id?: string }>;
            };
          };
          if (run.replySignal && (turn.message?.role !== 'assistant' || turn.message.stopReason !== 'stop')) {
            delete run.finalText;
            return;
          }
          if (turn.message?.role === 'user') invalidateFinal(run);
          if (turn.message?.role !== 'assistant') return;
          const text =
            turn.message.content
              ?.filter((part) => part.type === 'text')
              .map((part) => part.text ?? '')
              .join('') ?? '';
          // Tool starts can precede turn_end. Text in the same turn as a final is covered,
          // as is an exact transcript echo. Never infer coverage from a semantic similarity.
          const sameTurnFinal = turn.message.content?.some(
            (part) => part.type === 'toolCall' && part.id && run.attempts.get(part.id)?.phase === 'final',
          );
          const written = text.trim().replace(/\s+/gu, ' ');
          if (
            written &&
            !sameTurnFinal &&
            !Array.from(run.attempts.values()).some(
              (attempt) => attempt.finalText === written && finalCandidate(run, attempt) === 'fulfilled_final',
            )
          )
            invalidateFinal(run);
          if (turn.message.stopReason === 'toolUse') return;
          run.turnId = turn.turnId;
          run.finalText = text;
        },
      },
      {
        event: 'tool_execution_start',
        handle(event) {
          if (!closed) liveAgent.onToolExecutionStart(event);
          const start = event as { toolCallId?: string; toolName?: string };
          const run = nativeRuns.get(runIdFrom(event) ?? '');
          if (!run || run.generation !== voiceGeneration) return;
          if (start.toolName !== 'narrate') {
            invalidateFinal(run);
            return;
          }
          // A schema rejection never reaches execute, but still suppresses fallback.
          run.narrationAttempted = true;
          if (start.toolCallId && !run.attempts.has(start.toolCallId))
            run.attempts.set(start.toolCallId, { epoch: run.obligationEpoch, outcome: 'invalid' });
          if (start.toolCallId) pendingStarts.get(start.toolCallId)?.();
        },
      },
      {
        event: 'agent_settled',
        handle(event) {
          liveAgent.onSettled(event);
          const run = nativeRuns.get(runIdFrom(event) ?? '');
          if (!run || run.generation !== voiceGeneration) return;
          nativeRuns.delete(run.runId);
          const obligation = terminalObligation(run);
          // Only settlement can attest to all inputs, including steering during a run.
          if (run.replySignal) {
            const { personRequestId } = event as { personRequestId?: string };
            if (
              run.replySignal.aborted ||
              !run.finalText?.trim() ||
              typeof personRequestId !== 'string' ||
              !personRequestId.trim() ||
              claimedReplies.has(personRequestId)
            )
              return;
            claimedReplies.add(personRequestId);
          }
          // Native drive awaits settled hooks. Own the Voice response and physical
          // playback separately so capture and another native prompt cannot deadlock.
          narrationDrains.add(run);
          const draining = Effect.gen(function* () {
            yield* Effect.yieldNow;
            if (closed || run.generation !== voiceGeneration) return;
            if (run.replySignal) {
              if (!run.replySignal.aborted && repliesActive())
                yield* voiceIo(() => legacy.narrateFallback(run.finalText!, run.replySignal));
              return;
            }
            if (mode.state !== 'active') return;
            if (mode.selectedMode === 'live') {
              yield* voiceIo(() =>
                live.publishAgentResult(
                  `${run.runId}:${run.turnId ?? 'final'}`,
                  run.finalText,
                  live.requestsForRun(run.runId),
                ),
              );
              return;
            }
            if (run.supersededFor && run.supersededFor === ownership.snapshot().handoff?.requestId) return;
            if (!run.narrationAttempted && run.finalText) {
              yield* voiceIo(() => mode.narrateFallback(run.finalText!));
              if (closed || run.generation !== voiceGeneration) return;
            }
            if (obligation === 'unfulfilled_final' && cancelUnfulfilled(run)) {
              notify('Voice transfer was cancelled because source narration did not complete.', 'warning');
            }
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                if (closed || run.generation !== voiceGeneration || run.replySignal?.aborted) return;
                if (!run.replySignal) cancelUnfulfilled(run);
                reportFailure(error);
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                narrationDrains.delete(run);
              }),
            ),
            Effect.andThen(() =>
              !closed &&
              run.generation === voiceGeneration &&
              (ownership.snapshot().handoff || ownership.syncSnapshot().pendingTransfer)
                ? bridge.synchronizeEffect()
                : Effect.void,
            ),
          );
          void Effect.runPromiseWith(context)(draining, { signal: sessionLifetime.signal }).catch((error: unknown) => {
            if (!closed) reportFailure(error);
          });
        },
      },
      { event: 'session_shutdown', handle: close },
    ],
  };
}
