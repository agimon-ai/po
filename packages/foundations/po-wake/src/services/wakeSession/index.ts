import {
  PO_EPHEMERAL_FORK_CONTRACT,
  type EphemeralForkModelSelection,
  type ParentContextCursor,
  type PoEphemeralForkService,
} from '@agimon-ai/po-core/childSession';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHook, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_SELF_IMPROVE_CONTRACT, type PoSelfImprove } from '@agimon-ai/po-core/help';
import { resolveWakePeriodBounds } from '@agimon-ai/po-core/hubChannel';
import {
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_INTELLIGENCE_ENGINE_CONTRACT,
  type IntelligenceAuthorityContext,
  type PoIntelligenceAuthorityService,
  type PoIntelligenceEngineService,
  type ProvenancedIntelligenceItem,
  type SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import {
  ModelPromptUnavailableError,
  PO_MODEL_PROMPTS_CONTRACT,
  type ModelPromptService,
} from '@agimon-ai/po-core/modelPrompts';
import { isModelTierName, PO_MODEL_TIERS_CONTRACT, type ModelTierService } from '@agimon-ai/po-core/modelTiers';
import { PO_PERSON_TIME_ZONE_CONTRACT } from '@agimon-ai/po-core/personTimeZone';
import type { PoInvocationService } from '@agimon-ai/po-core/pluginAbi';
import { PO_AUDIT_TRAIL_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { EMPTY_PACKAGE_RESOURCE, PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_MODEL_SETTINGS_CONTRACT } from '@agimon-ai/po-core/sharedModels';
import {
  PROFILE_ADMIN_CONTRACT,
  PROFILE_RESOLUTION_TIMEOUT_MS,
  PROFILE_RUNTIME_CONTRACT,
  createDeadline,
  type ProfileRuntime,
  type ProfileRuntimeSnapshot,
} from '@agimon-ai/po-profile';
import { Context, Effect, References } from 'effect';

import {
  EVALUATOR_DEFAULT_MAX_TURNS,
  EVALUATOR_DEFAULT_TIMEOUT_MS,
  EVALUATOR_MAX_MAX_TURNS,
  EVALUATOR_MAX_TIMEOUT_MS,
  EVALUATOR_MIN_MAX_TURNS,
  EVALUATOR_MIN_TIMEOUT_MS,
  WAKE_CHECKPOINT_TYPE,
  WAKE_OUTCOME_TYPE,
} from '../../constants/wake';
import { idleReasons } from '../../schemas/wakeCheckpoint';
import type { SteeringDecisionEvidenceEntry, SteeringDecisionValidationContext } from '../../schemas/wakeDecision';
import { type PoWakeRecordsService, WAKE_OWNER_REQUEST, type WakeProvider } from '../../schemas/wakeRecords';
import { registerModelTiers } from '../modelTiersNamespace';
import { registerPrompts } from '../promptsNamespace';
import { buildSteeringEvaluationPrompt, listDueWork, PLANNED_WAKE_ID } from '../steeringPrompt';
import { idleReason, createWake, describeWake, digest, readWakeRecords } from '../wake';
import {
  WAKE_ADMISSION_CONTRACT,
  type WakeAdmission,
  type WakeEvaluationRequest,
  type WakeEvaluationResult,
  type WakeOpportunityMetadata,
  type WakeOutcome,
  type WakeOutcomeEntry,
} from '../wake/type';
import { registerWakeAdmin } from '../wakeAdmin';
import type { WakeEvaluatorSettings, WakePlannerSettings } from '../wakeDeadlines/type';
import { canonicalizeWakeOwnerPrincipal } from '../wakeDispositions';
import { createWakeEvaluationBridge, isExcludedWakeEntry } from '../wakeEvaluationBridge';
import type {
  WakeEvidenceRefreshCheckResult,
  WakeMainCommittedEntry,
  WakeMainEntriesSnapshot,
  WakeMainSessionObserver,
  WakeMainSessionSignal,
} from '../wakeEvaluationBridge/type';
import { evaluateWake, evaluateWakeModels, WAKE_PROMPTS } from '../wakeEvaluator';
import { wakeInspection } from '../wakeInspection';
import { createWakeNamespace } from '../wakeNamespace';
import type { WakePlanner } from '../wakeNamespace/type';
import type { WakeRoot } from '../wakeRoot/type';
import { createWakeTelemetry, sanitizeWakeUsage } from '../wakeTelemetry';
import {
  checkpointChangesAt,
  checkpointHint,
  checkpointScope,
  checkpointSeen,
  unchangedCheckpoint,
} from './checkpoint';
import type { WakeSessionScope, WakeSessionState } from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const SESSION_DETACHED = 'Wake session detached.';
const NAMESPACE_SOURCE = '@agimon-ai/po-wake';
const WAKE_SKILL_PATH = 'src/prompts/codemode-how-to-wake/SKILL.md';
const MAX_OBSERVER_SCAN_ENTRIES = 256;

const clampInteger = (value: number | undefined, min: number, max: number, fallback: number): number => {
  const candidate = value ?? fallback;
  if (!Number.isFinite(candidate)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(candidate)));
};

const parseModelSpec = (
  spec: string,
): { readonly ok: true; readonly value: EphemeralForkModelSelection } | { readonly ok: false } => {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return { ok: false };
  const provider = trimmed.slice(0, slash).trim();
  const id = trimmed.slice(slash + 1).trim();
  if (!provider || !id) return { ok: false };
  return { ok: true, value: { provider, id } };
};

/**
 * A tier-named planner choice (`fast`, `standard`, `strong`) as the first healthy model of that host tier, with
 * the tier's reasoning unless the choice names its own. No model in the tier falls back to the session model.
 */
export async function expandPlannerTier(
  settings: WakePlannerSettings,
  tiers: Pick<ModelTierService, 'resolve'> | undefined,
): Promise<WakePlannerSettings> {
  const { model, ...rest } = settings;
  if (!model || !isModelTierName(model)) return settings;
  const choice = tiers
    ? await tiers
        .resolve({ consumer: 'po-wake', tier: model, session: 'never' })
        .then((result) => result.choices[0])
        .catch(() => undefined)
    : undefined;
  if (!choice) return rest;
  return {
    ...rest,
    model: choice.model,
    ...(rest.thinkingLevel === undefined && choice.thinking
      ? { thinkingLevel: choice.thinking as WakePlannerSettings['thinkingLevel'] }
      : {}),
  };
}

export const resolveEvaluatorConfig = (
  evaluatorSettings: WakeEvaluatorSettings,
  plannerSettings: WakePlannerSettings,
  promptDefaults: { readonly maxTurns: number; readonly timeoutMs: number },
  /** Host fast tier and higher tiers (healthy), each with its own thinking effort. */
  tierModels: readonly { readonly model: string; readonly thinking?: string }[] = [],
):
  | { readonly ok: false }
  | {
      readonly ok: true;
      readonly models: readonly (EphemeralForkModelSelection | undefined)[];
      readonly thinkingLevel?: string;
      readonly maxTurns: number;
      readonly timeoutMs: number;
    } => {
  if (evaluatorSettings.enabled === false) return { ok: false };
  // Wake checks use the host fast tier (and higher tiers), then the planner model, then the session model.
  // Saved wake model lists from older versions are ignored.
  const models: (EphemeralForkModelSelection | undefined)[] = [];
  for (const entry of tierModels) {
    const parsed = parseModelSpec(entry.model);
    if (parsed.ok && !models.some((m) => m?.provider === parsed.value.provider && m.id === parsed.value.id))
      models.push({ ...parsed.value, ...(entry.thinking ? { thinkingLevel: entry.thinking } : {}) });
  }
  const planner = plannerSettings.model && parseModelSpec(plannerSettings.model);
  const plannerModel = planner && planner.ok ? planner.value : undefined;
  if (!plannerModel || !models.some((m) => m?.provider === plannerModel.provider && m.id === plannerModel.id))
    models.push(plannerModel);
  // Without tiers this stays exactly [planner] or [session]; with tiers the session model is the last fallback.
  if (models.length > 1 && plannerModel) models.push(undefined);
  return {
    ok: true,
    models,
    ...(plannerSettings.thinkingLevel ? { thinkingLevel: plannerSettings.thinkingLevel } : {}),
    maxTurns: clampInteger(
      evaluatorSettings.maxTurns,
      EVALUATOR_MIN_MAX_TURNS,
      EVALUATOR_MAX_MAX_TURNS,
      clampInteger(
        promptDefaults.maxTurns,
        EVALUATOR_MIN_MAX_TURNS,
        EVALUATOR_MAX_MAX_TURNS,
        EVALUATOR_DEFAULT_MAX_TURNS,
      ),
    ),
    timeoutMs: clampInteger(
      evaluatorSettings.timeoutMs,
      EVALUATOR_MIN_TIMEOUT_MS,
      EVALUATOR_MAX_TIMEOUT_MS,
      clampInteger(
        promptDefaults.timeoutMs,
        EVALUATOR_MIN_TIMEOUT_MS,
        EVALUATOR_MAX_TIMEOUT_MS,
        EVALUATOR_DEFAULT_TIMEOUT_MS,
      ),
    ),
  };
};

const allPacketItems = (packet: SteeringPacket): readonly ProvenancedIntelligenceItem[] => [
  ...packet.directions,
  ...packet.signals,
  ...packet.guidance,
  ...packet.opportunities,
  ...packet.suppressions,
];

const sameSortedStrings = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

const matchesAuthority = (
  candidate: IntelligenceAuthorityContext | undefined,
  expected: IntelligenceAuthorityContext,
): candidate is IntelligenceAuthorityContext =>
  Boolean(
    candidate &&
    candidate.trustedAssistant === true &&
    candidate.authorityFingerprint === expected.authorityFingerprint &&
    candidate.sessionGeneration === expected.sessionGeneration &&
    candidate.partitionKey === expected.partitionKey &&
    candidate.lane === expected.lane &&
    candidate.principalIssuer === expected.principalIssuer &&
    candidate.principalSubject === expected.principalSubject &&
    candidate.identityKind === expected.identityKind &&
    candidate.constituency === expected.constituency &&
    candidate.spaceId === expected.spaceId &&
    candidate.parentSpaceId === expected.parentSpaceId &&
    candidate.workspaceId === expected.workspaceId &&
    candidate.sessionId === expected.sessionId &&
    candidate.seatId === expected.seatId &&
    sameSortedStrings(candidate.grants, expected.grants) &&
    sameSortedStrings(candidate.permittedDestinations, expected.permittedDestinations),
  );

const matchesPacketAuthority = (packet: SteeringPacket, expected: IntelligenceAuthorityContext): boolean =>
  packet.authorityFingerprint === expected.authorityFingerprint &&
  packet.sessionGeneration === expected.sessionGeneration &&
  packet.partitionKey === expected.partitionKey &&
  packet.lane === expected.lane;

/** Expiry times are left out: plugins set them again on every read, so they never mean that the evidence changed. */
const buildEvidenceRevisionVector = (packet: SteeringPacket): string => {
  const entries = allPacketItems(packet)
    .map((entry) => `${entry.kind}:${entry.id}@${entry.revision}`)
    .sort();
  const handles = packet.inspections.map((handle) => `handle:${handle.handleId}@${handle.contributorId}`).sort();
  const degraded = packet.degradedContributors.map((entry) => `degraded:${entry.source}@${entry.reason}`).sort();
  return [
    packet.sessionGeneration,
    packet.authorityFingerprint,
    packet.partitionKey,
    packet.lane,
    packet.state,
    ...entries,
    ...handles,
    ...degraded,
  ].join('|');
};

const collectPacketRefs = (packet: SteeringPacket): readonly string[] => {
  const refs = new Set<string>();
  for (const entry of allPacketItems(packet)) {
    refs.add(entry.id);
  }
  for (const handle of packet.inspections) {
    refs.add(handle.handleId);
  }
  return [...refs];
};

const buildSteeringEvidenceMap = (
  packet: SteeringPacket,
  authority: IntelligenceAuthorityContext,
): Map<string, SteeringDecisionEvidenceEntry> => {
  const evidence = new Map<string, SteeringDecisionEvidenceEntry>();
  for (const entry of allPacketItems(packet)) {
    if (
      entry.provenance.authorityFingerprint !== authority.authorityFingerprint ||
      entry.provenance.sessionGeneration !== authority.sessionGeneration ||
      entry.provenance.partitionKey !== authority.partitionKey
    ) {
      continue;
    }
    evidence.set(entry.id, {
      id: entry.id,
      lane: packet.lane,
      audience: entry.audience,
      partitionKey: entry.provenance.partitionKey,
      authorityFingerprint: entry.provenance.authorityFingerprint,
      expiresAt: entry.expiresAt,
      validUntil: entry.provenance.validUntil,
      permittedDestinations: entry.provenance.permittedDestinations,
      kind: entry.kind,
    });
  }
  return evidence;
};
const toMainCommittedEntry = (raw: Record<string, unknown>): WakeMainCommittedEntry | undefined => {
  const seq = raw['seq'];
  const id = typeof seq === 'number' && Number.isFinite(seq) ? seq : raw['id'];
  if (typeof id !== 'number' || !Number.isFinite(id)) return undefined;
  const message =
    typeof raw['message'] === 'object' && raw['message'] !== null && !Array.isArray(raw['message'])
      ? (raw['message'] as Readonly<Record<string, unknown>>)
      : undefined;
  return {
    id: id as ParentContextCursor,
    type: typeof raw['type'] === 'string' ? raw['type'] : '',
    ...(typeof raw['timestamp'] === 'number' ? { timestamp: raw['timestamp'] } : {}),
    ...(typeof raw['customType'] === 'string' ? { customType: raw['customType'] } : {}),
    ...(typeof raw['role'] === 'string' ? { role: raw['role'] } : {}),
    ...(typeof raw['source'] === 'string' ? { source: raw['source'] } : {}),
    ...(message ? { message } : {}),
    ...('data' in raw ? { data: raw['data'] } : {}),
    ...(typeof raw['text'] === 'string' ? { text: raw['text'] } : {}),
  };
};

const createMainSessionObserver = (
  getSession: () => PoHeadlessHostService['context']['session'] | undefined,
  invocation?: PoInvocationService,
): {
  readonly observer: WakeMainSessionObserver;
  emit(signal: WakeMainSessionSignal): void;
  dispose(): void;
} => {
  const listeners = new Set<(signal: WakeMainSessionSignal) => void>();
  const idleWaiters = new Set<() => void>();
  const resolveIdleWaiters = () => {
    for (const resolve of idleWaiters) {
      idleWaiters.delete(resolve);
      resolve();
    }
  };
  const observer: WakeMainSessionObserver = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async readCommittedEntries(afterEntryId?: ParentContextCursor): Promise<WakeMainEntriesSnapshot> {
      const session = getSession();
      if (!session?.entriesNewestFirst) {
        return {
          entries: [],
          headEntryId: undefined,
          ...(afterEntryId !== undefined ? { cursorInvalidated: true } : {}),
        };
      }
      if (afterEntryId === undefined) {
        for await (const raw of session.entriesNewestFirst({ limit: 1 })) {
          const entry = toMainCommittedEntry(raw);
          return { entries: [], headEntryId: entry?.id };
        }
        return { entries: [], headEntryId: undefined };
      }
      const collected: WakeMainCommittedEntry[] = [];
      let headEntryId: ParentContextCursor | undefined;
      let foundCursor = false;
      let scanned = 0;
      for await (const raw of session.entriesNewestFirst()) {
        const entry = toMainCommittedEntry(raw);
        if (!entry) continue;
        if (headEntryId === undefined) headEntryId = entry.id;
        if (entry.id === afterEntryId) {
          foundCursor = true;
          break;
        }
        if (entry.type === 'compaction') {
          return { entries: collected.reverse(), headEntryId, cursorInvalidated: true };
        }
        collected.push(entry);
        scanned += 1;
        if (scanned >= MAX_OBSERVER_SCAN_ENTRIES) break;
      }
      return {
        entries: collected.reverse(),
        headEntryId,
        cursorInvalidated: !foundCursor,
      };
    },
    async activity() {
      const session = getSession();
      if (!session?.activity) return { isIdle: false, hasPendingMessages: true };
      const snapshot = await session.activity();
      return {
        isIdle: snapshot.isIdle,
        hasPendingMessages: snapshot.hasPendingMessages,
        ...(snapshot.operationId !== undefined ? { operationId: snapshot.operationId } : {}),
      };
    },
    async waitForIdle(signal: AbortSignal): Promise<void> {
      if (signal.aborted) return;
      const current = await observer.activity();
      if (current.isIdle && !current.hasPendingMessages) return;
      const wait = Effect.callback<void>((resume) => {
        const done = () => {
          idleWaiters.delete(done);
          resume(Effect.void);
        };
        if (signal.aborted) {
          resume(Effect.void);
          return;
        }
        idleWaiters.add(done);
        return Effect.sync(() => {
          idleWaiters.delete(done);
        });
      });
      await (invocation
        ? invocation.runExit(wait, { signal })
        : Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info'))(wait, { signal }));
    },
  };
  return {
    observer,
    emit(signal) {
      for (const listener of listeners) listener(signal);
      if (signal === 'agent_settled') resolveIdleWaiters();
    },
    dispose() {
      listeners.clear();
      resolveIdleWaiters();
    },
  };
};
export function mountWakeSession(create: () => WakeSessionState, scope: WakeSessionScope) {
  return Effect.gen(function* () {
    const session = yield* Effect.acquireRelease(Effect.sync(create), (state) =>
      Effect.promise(() => state.onDispose()),
    );
    for (const service of session.services) {
      yield* Effect.acquireRelease(
        Effect.sync(() => service(scope)),
        (cleanup) => Effect.sync(() => cleanup?.()),
      );
    }
    return session.value;
  });
}

export function createWakeSessionState(
  agent: PoHeadlessHostService | undefined,
  root: WakeRoot,
  owner: { workspaceId: string; sessionId: string },
  now: () => number = Date.now,
  invocation?: PoInvocationService,
): WakeSessionState {
  const logWarn = (message: string): void => {
    if (invocation) void invocation.runExit(Effect.logWarning(message));
    else Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(Effect.logWarning(message));
  };
  const logDebug = (message: string): void => {
    if (invocation) void invocation.runExit(Effect.logDebug(message));
    else Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(Effect.logDebug(message));
  };
  const providers: WakeProvider[] = [];
  let lastReady:
    | { runtime: ProfileRuntime; generation: number; periodMs?: number; minPeriodMs?: number; maxPeriodMs?: number }
    | undefined;
  let profileRuntime: ProfileRuntime | undefined;
  let admission: WakeAdmission | undefined;
  let ephemeralFork: PoEphemeralForkService | undefined;
  let modelTiers: Pick<ModelTierService, 'resolve' | 'report'> | undefined;
  let modelPrompts: ModelPromptService | undefined;
  let intelligenceEngine: PoIntelligenceEngineService | undefined;
  let intelligenceAuthority: PoIntelligenceAuthorityService | undefined;
  const mainObserver = createMainSessionObserver(() => agent?.context.session, invocation);
  let translate: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => formatMessage(fallback, vars);
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translate(key, fallback, vars);
  const lifetime = new AbortController();
  const isTrustedAssistant = () => !lifetime.signal.aborted && !!root.trustedAssistantSession(owner);
  let timeZone: () => string | undefined = () => undefined;
  let selfImprove: PoSelfImprove | undefined;
  const telemetry = createWakeTelemetry({
    warn: logWarn,
    cwd: agent?.context.cwd,
    workspaceRoot: agent?.context.repoRoot,
    env: agent?.context.environment,
  });
  const readProfileToken = (): string | undefined => {
    const selection = profileRuntime?.readSelection();
    if (!selection) return undefined;
    return `${selection.profileName ?? ''}:${selection.generation}`;
  };
  const evaluate = async (request: WakeEvaluationRequest): Promise<WakeEvaluationResult> => {
    const startedAt = now();
    const evaluationId = request.evaluationId ?? `wake-eval-${crypto.randomUUID()}`;
    if (lifetime.signal.aborted || request.signal.aborted || !isTrustedAssistant()) {
      return {
        status: 'superseded',
        reason: lifetime.signal.aborted || request.signal.aborted ? 'aborted' : 'revoked',
      };
    }
    const safeResolveAuthority = (): IntelligenceAuthorityContext | undefined => {
      if (!intelligenceAuthority) return undefined;
      try {
        const authority = intelligenceAuthority.resolve();
        if (authority?.sessionId !== owner.sessionId) return undefined;
        if (authority.workspaceId !== undefined && authority.workspaceId !== owner.workspaceId) return undefined;
        return authority;
      } catch {
        logWarn('[po-wake] failed to resolve intelligence authority');
        return undefined;
      }
    };
    let evaluatorSettings: WakeEvaluatorSettings = {};
    let plannerSettings: WakePlannerSettings = {};
    try {
      [evaluatorSettings, plannerSettings] = await Promise.all([
        root.evaluator(),
        root.planner().then((settings) => expandPlannerTier(settings, modelTiers)),
      ]);
    } catch (error) {
      logWarn(
        `[po-wake] failed to read evaluator settings for ${request.prompt.slot} (${error instanceof Error ? error.name : 'UnknownError'})`,
      );
      return {
        status: 'unavailable',
        reason: 'unavailable',
        failureStage: 'settings',
        durationMs: Math.max(0, now() - startedAt),
      };
    }
    const evidenceEnabled = evaluatorSettings.steeringPacketEnabled !== false;
    // Due and planned work is still checked without the evidence service, from the conversation and the host's own list.
    // Only an optional check-in waits until the service is back.
    const withoutEvidence =
      evidenceEnabled && request.prompt.slot !== 'reminder' && (!intelligenceEngine || !intelligenceAuthority);
    if (withoutEvidence)
      logWarn('[po-wake] the evidence service is missing; checking ' + request.prompt.slot + ' work without it');
    const steeringRequested = evidenceEnabled && !withoutEvidence;
    if (evaluatorSettings.enabled === false) {
      return { status: 'disabled' };
    }
    if (!ephemeralFork) {
      return {
        status: 'unavailable',
        reason: 'unavailable',
        failureStage: 'fork_service',
        durationMs: Math.max(0, now() - startedAt),
      };
    }
    const tierModels = modelTiers
      ? await modelTiers
          .resolve({ consumer: 'po-wake', tier: 'fast', session: 'never' })
          .then((result) => result.choices.map(({ model, thinking }) => ({ model, ...(thinking ? { thinking } : {}) })))
          .catch(() => [])
      : [];
    const config = resolveEvaluatorConfig(evaluatorSettings, plannerSettings, request.prompt, tierModels);
    if (!config.ok) {
      return {
        status: 'unavailable',
        reason: 'invalid_config',
        failureStage: 'config',
        defer: true,
        durationMs: Math.max(0, now() - startedAt),
      };
    }
    const initialProfile = profileRuntime?.readSelection();
    const initialProfileToken = readProfileToken();
    const signals = [lifetime.signal, request.signal, ...(initialProfile?.signal ? [initialProfile.signal] : [])];
    const combinedSignal = AbortSignal.any(signals);
    const isAllowed = async (): Promise<boolean> => {
      if (combinedSignal.aborted || !isTrustedAssistant()) return false;
      if (readProfileToken() !== initialProfileToken) return false;
      if (admission && !(await admission.authorize())) return false;
      return request.isCurrent();
    };
    const dueWork = listDueWork(request.prompt.records);
    /** Cited IDs the host verifies itself: right before the hand-over it reads the same records again. */
    const hostRefs: ReadonlySet<string> = new Set([
      ...dueWork.map(({ id }) => id),
      ...(request.prompt.selfPrompt?.trim() ? [PLANNED_WAKE_ID] : []),
    ]);
    let initialAuthority: IntelligenceAuthorityContext | undefined;
    let currentPacket: SteeringPacket | undefined;
    let currentEvidenceRevision: string | undefined;
    if (steeringRequested) {
      if (!intelligenceEngine || !intelligenceAuthority) {
        return {
          status: 'unavailable',
          reason: 'unavailable',
          failureStage: !intelligenceEngine ? 'intelligence_engine' : 'intelligence_authority',
          durationMs: Math.max(0, now() - startedAt),
        };
      }
      initialAuthority = safeResolveAuthority();
      if (!initialAuthority || initialAuthority.trustedAssistant !== true) {
        return { status: 'superseded', reason: 'revoked', durationMs: Math.max(0, now() - startedAt) };
      }
      try {
        currentPacket = await intelligenceEngine.collectPacket({
          authority: initialAuthority,
          reason: `wake:${request.prompt.slot}`,
          requestedAt: new Date(now()).toISOString(),
          deadlineMs: config.timeoutMs,
          signal: combinedSignal,
        });
      } catch (error) {
        logWarn(
          `[po-wake] failed to collect steering packet for ${request.prompt.slot} (${error instanceof Error ? error.name : 'UnknownError'})`,
        );
        return {
          status: 'unavailable',
          reason: 'unavailable',
          failureStage: 'packet',
          durationMs: Math.max(0, now() - startedAt),
        };
      }
      const liveAfterCollect = safeResolveAuthority();
      if (
        !matchesAuthority(liveAfterCollect, initialAuthority) ||
        !matchesPacketAuthority(currentPacket, initialAuthority)
      ) {
        return { status: 'superseded', reason: 'revoked', durationMs: Math.max(0, now() - startedAt) };
      }
      const initialRefs = collectPacketRefs(currentPacket);
      if (initialRefs.length > 0) {
        const check = await intelligenceEngine.revalidate(initialRefs, liveAfterCollect, combinedSignal);
        if (!check.valid) {
          return { status: 'superseded', reason: 'superseded', durationMs: Math.max(0, now() - startedAt) };
        }
      }
      currentEvidenceRevision = buildEvidenceRevisionVector(currentPacket);
    }
    const session = agent?.context.session;
    const conversationId = session?.conversationId;
    const checkpointAuthority = initialAuthority ?? safeResolveAuthority();
    const viewedSessionId = agent?.context.sessionId;
    // The host builds a new session view on every read, so only its IDs say whether it is still the same conversation.
    const sameScope = () =>
      viewedSessionId === agent?.context.sessionId &&
      conversationId === agent?.context.session?.conversationId &&
      (checkpointAuthority ? matchesAuthority(safeResolveAuthority(), checkpointAuthority) : !intelligenceAuthority);
    const skipUnchanged = async (): Promise<WakeEvaluationResult | undefined> => {
      try {
        const seen = await checkpointSeen(request.prompt, currentPacket);
        if (!session || seen === undefined) return undefined;
        const { headEntryId } = await mainObserver.observer.readCommittedEntries();
        const scope = await checkpointScope(owner, initialProfile?.profileName, steeringRequested, checkpointAuthority);
        const saved = await session.customSnapshot?.(WAKE_CHECKPOINT_TYPE);
        if (!saved?.available) return undefined;
        const observer = mainObserver.observer;
        const same = await unchangedCheckpoint(seen, saved.entry?.['data'], scope, now(), headEntryId, observer);
        const activity = await observer.activity();
        if (!same || !activity.isIdle || activity.hasPendingMessages || !(await isAllowed()) || !sameScope())
          return undefined;
        return {
          status: 'unchanged',
          ...(same.changesAt === undefined ? {} : { nextDelayMs: same.changesAt - now() }),
          durationMs: Math.max(0, now() - startedAt),
        };
      } catch (error) {
        // Anything unread is unknown, and unknown is never unchanged.
        logWarn(
          `[po-wake] failed to compare with the last check (${error instanceof Error ? error.name : 'UnknownError'}); evaluating`,
        );
        return undefined;
      }
    };
    const unchanged = await skipUnchanged();
    if (unchanged) return unchanged;
    return evaluateWakeModels(config, now, startedAt, combinedSignal, async (model, maxTurns, remainingMs, signal) => {
      // Each private fork needs its own cursor and freshness gate.
      let scope: Awaited<ReturnType<typeof checkpointScope>> | undefined;
      let hint: string | undefined;
      const isSteeringAllowed = async (): Promise<boolean> => {
        if (!(await isAllowed())) return false;
        if (hint && !sameScope()) return false;
        if (!steeringRequested) return true;
        if (!initialAuthority || !intelligenceEngine) return false;
        const liveAuth = safeResolveAuthority();
        return matchesAuthority(liveAuth, initialAuthority);
      };
      const resolveSteeringValidationContext = (): SteeringDecisionValidationContext | undefined => {
        if (!steeringRequested || !initialAuthority || !currentPacket) return undefined;
        const liveAuth = safeResolveAuthority();
        if (!matchesAuthority(liveAuth, initialAuthority)) return undefined;
        if (!matchesPacketAuthority(currentPacket, initialAuthority)) return undefined;
        return {
          now: now(),
          lane: liveAuth.lane,
          partitionKey: liveAuth.partitionKey,
          authorityFingerprint: liveAuth.authorityFingerprint,
          sessionGeneration: liveAuth.sessionGeneration,
          packetSessionGeneration: currentPacket.sessionGeneration,
          packetAuthorityFingerprint: currentPacket.authorityFingerprint,
          packetPartitionKey: currentPacket.partitionKey,
          packetLane: currentPacket.lane,
          permittedDestinations: liveAuth.permittedDestinations,
          evidence: buildSteeringEvidenceMap(currentPacket, liveAuth),
          supportsCoordination: false,
          coordinationTargets: [],
          hostRefs,
        };
      };
      const refreshSteeringPacketIfChanged = async (options: {
        readonly allowRefresh: boolean;
      }): Promise<WakeEvidenceRefreshCheckResult> => {
        if (!steeringRequested || !intelligenceEngine || !initialAuthority) return { status: 'revoked' };
        if (!(await isSteeringAllowed())) return { status: 'revoked' };
        const before = safeResolveAuthority();
        if (!matchesAuthority(before, initialAuthority)) return { status: 'revoked' };
        try {
          const refreshed = await intelligenceEngine.collectPacket({
            authority: before,
            reason: `wake-refresh:${request.prompt.slot}`,
            requestedAt: new Date(now()).toISOString(),
            deadlineMs: remainingMs(),
            signal,
          });
          const after = safeResolveAuthority();
          if (!matchesAuthority(after, initialAuthority) || !matchesPacketAuthority(refreshed, initialAuthority)) {
            return { status: 'revoked' };
          }
          const validUntilMs = Date.parse(refreshed.validUntil);
          if (!Number.isFinite(validUntilMs) || validUntilMs <= now()) {
            return { status: 'stale' };
          }
          const nextRevision = buildEvidenceRevisionVector(refreshed);
          if (nextRevision === currentEvidenceRevision) {
            return { status: 'unchanged' };
          }
          if (!options.allowRefresh) {
            return { status: 'stale' };
          }
          const refs = collectPacketRefs(refreshed);
          if (refs.length > 0) {
            const check = await intelligenceEngine.revalidate(refs, after, combinedSignal);
            if (!check.valid) {
              const revoked = check.invalidRefs.some(
                (entry) => entry.reason === 'revoked' || entry.reason === 'authority-changed',
              );
              return { status: revoked ? 'revoked' : 'stale' };
            }
          }
          const finalAuth = safeResolveAuthority();
          if (!(await isSteeringAllowed()) || !matchesAuthority(finalAuth, initialAuthority)) {
            return { status: 'revoked' };
          }
          currentPacket = refreshed;
          currentEvidenceRevision = nextRevision;
          const promptText = [
            'Evidence revision changed during evaluation. The previous SteeringPacket and its citable IDs are superseded by the refreshed SteeringPacket below.',
            '',
            buildSteeringEvaluationPrompt({
              slot: request.prompt.slot,
              now: now(),
              ...(request.prompt.records !== undefined ? { records: request.prompt.records } : {}),
              ...(request.prompt.guidance !== undefined ? { guidance: request.prompt.guidance } : {}),
              ...(request.prompt.setups !== undefined ? { setups: request.prompt.setups } : {}),
              ...(request.prompt.selfPrompt !== undefined ? { selfPrompt: request.prompt.selfPrompt } : {}),
              ...(request.prompt.timeZone !== undefined ? { timeZone: request.prompt.timeZone } : {}),
              maxTurns,
              timeoutMs: remainingMs(),
              packet: refreshed,
              ...(hint ? { checkpointHint: hint } : {}),
              ...(request.prompt.steeringTypedLinks !== undefined
                ? { typedLinks: request.prompt.steeringTypedLinks }
                : {}),
              supportsCoordination: false,
              supportedCoordinationTargets: [],
            }),
          ].join('\n');
          return { status: 'refreshed', promptText, evidenceRevision: nextRevision };
        } catch {
          return { status: 'stale' };
        }
      };
      const bridge = createWakeEvaluationBridge({
        runId: evaluationId,
        observer: mainObserver.observer,
        invocation,
        signal,
        live: () => !combinedSignal.aborted && isTrustedAssistant(),
        profileToken: readProfileToken,
        isAuthorized: isSteeringAllowed,
        ...(steeringRequested
          ? {
              authorityFingerprint: () => safeResolveAuthority()?.authorityFingerprint,
              refreshEvidenceIfChanged: refreshSteeringPacketIfChanged,
              maxPacketRefreshes: 1,
            }
          : {}),
        now,
      });
      let failureStage: 'snapshot' | 'fork_open' | 'fork_attach' | 'evaluation' = 'snapshot';
      let fork: Awaited<ReturnType<PoEphemeralForkService['open']>> | undefined;
      try {
        const forkAt = await bridge.snapshotForkAt();
        if (session && sameScope()) {
          try {
            scope = await checkpointScope(owner, initialProfile?.profileName, steeringRequested, checkpointAuthority);
            const saved = await session.customSnapshot?.(WAKE_CHECKPOINT_TYPE);
            if (saved?.available)
              hint = await checkpointHint(saved.entry?.['data'], scope, now(), forkAt, mainObserver.observer);
          } catch (error) {
            // Missing coverage, unavailable storage and invalid cursors never restrict normal retrieval.
            logWarn(
              `[po-wake] failed to read retrieval checkpoint (${error instanceof Error ? error.name : 'UnknownError'}); evaluating without it`,
            );
          }
        }
        if (!(await isSteeringAllowed())) {
          const durationMs = Math.max(0, now() - startedAt);
          const reason = combinedSignal.aborted
            ? 'aborted'
            : readProfileToken() !== initialProfileToken
              ? 'superseded'
              : 'revoked';
          return { status: 'superseded', reason, durationMs, freshnessRefreshes: bridge.state().reevaluations };
        }
        const timeoutMs = remainingMs();
        if (signal.aborted || timeoutMs <= 0)
          return { status: 'unavailable', reason: 'timeout', failureStage: 'evaluation' };
        const selected = model ?? agent?.context.model;
        failureStage = 'fork_open';
        fork = await ephemeralFork!.open({
          ...wakeInspection(
            steeringRequested ? { includeIntelligence: true, verifyBeforeTool: isSteeringAllowed } : undefined,
          ),
          ...(forkAt !== undefined ? { forkAt } : {}),
          ...(model ? { model } : {}),
          // A tier entry carries its own effort; otherwise the planner's effort applies.
          ...((model?.thinkingLevel ?? config.thinkingLevel)
            ? { thinkingLevel: model?.thinkingLevel ?? config.thinkingLevel }
            : {}),
          maxTurns,
          timeoutMs,
          signal,
          isAuthorized: isSteeringAllowed,
          metadata: {
            kind: 'wake-evaluation',
            slot: request.prompt.slot,
            requestId: request.row.requestId,
            evaluationId,
          },
        });
        failureStage = 'fork_attach';
        await bridge.attachFork(fork);
        failureStage = 'evaluation';
        let reminderInput: string | undefined;
        const outcome = await evaluateWake({
          runId: evaluationId,
          fork,
          prompt: {
            ...request.prompt,
            ...(hint ? { checkpointHint: hint } : {}),
            maxTurns,
            timeoutMs,
            ...(steeringRequested && currentPacket
              ? { steeringPacket: currentPacket, supportsCoordination: false, supportedCoordinationTargets: [] }
              : {}),
          },
          maxTurns,
          signal,
          isAllowed: isSteeringAllowed,
          ...(steeringRequested ? { resolveSteeringValidationContext } : {}),
          beforeAccept: (state) => bridge.gateIdle(state),
          composePrompt: async (definition, context) => {
            const service = modelPrompts;
            if (!service) throw new ModelPromptUnavailableError(definition.id);
            const composed = await service.compose(definition, context);
            if (composed.source !== 'default') logDebug('[po-wake] prompt ' + composed.revision);
            // The initial prompt comes first. Corrections and wrap-up must not replace it.
            if (request.prompt.slot === 'reminder') reminderInput ??= composed.text;
            return composed.text;
          },
        });
        const durationMs = Math.max(0, now() - startedAt);
        const freshnessRefreshes = bridge.state().reevaluations;
        const usage = sanitizeWakeUsage(outcome.usage);
        const diagnostics = {
          ...(selected ? { model: selected.provider + '/' + selected.id } : {}),
          ...(usage ? { usage } : {}),
        };
        const commitCheckpoint = async () => {
          if (outcome.status !== 'act' && outcome.status !== 'no-op') return;
          if (!session || !scope || !Number.isSafeInteger(outcome.syncedCursor) || outcome.syncedCursor < 1) return;
          try {
            const delta = await mainObserver.observer.readCommittedEntries(outcome.syncedCursor);
            if (delta.cursorInvalidated || (outcome.status === 'no-op' && !delta.entries.every(isExcludedWakeEntry)))
              return;
            if (
              !(await isSteeringAllowed()) ||
              !sameScope() ||
              combinedSignal.aborted ||
              !isTrustedAssistant() ||
              readProfileToken() !== initialProfileToken
            )
              return;
            // More than one turn means tools or corrections, so the check saw things outside its evidence.
            const seen =
              outcome.status === 'no-op' && outcome.turnsUsed === 1
                ? await checkpointSeen(request.prompt, currentPacket)
                : undefined;
            const changesAt = seen && checkpointChangesAt(request.prompt, outcome.decision.nextWakeMs, now());
            await session.appendCustomEntry(WAKE_CHECKPOINT_TYPE, {
              version: 1,
              ...scope,
              at: now(),
              outcome: outcome.status,
              cursor: outcome.syncedCursor,
              ...(outcome.status === 'no-op' ? { reason: idleReason(request.prompt.records ?? [], now()) } : {}),
              ...(outcome.decision.checkpoint ? { notes: outcome.decision.checkpoint } : {}),
              ...(seen ? { seen } : {}),
              ...(changesAt ? { changesAt } : {}),
            });
            // Keep prompt content local to the session, outside telemetry and reusable hints.
            if (reminderInput !== undefined) {
              const TRACE_SAFETY_LIMIT = 65_536;
              const { shouldAct, action, nextWakeMs, checkpoint } = outcome.decision;
              await session.appendCustomEntry('po.wake-reminder-trace', {
                version: 1,
                at: now(),
                evaluationId,
                model: model ? model.provider + '/' + model.id : 'session',
                input: reminderInput.slice(0, TRACE_SAFETY_LIMIT),
                truncated: reminderInput.length > TRACE_SAFETY_LIMIT,
                status: outcome.status,
                turnsUsed: outcome.turnsUsed,
                freshnessRefreshes,
                decision: {
                  shouldAct,
                  action,
                  nextWakeMs: nextWakeMs ?? null,
                  rationale: checkpoint?.rationale ?? null,
                  evidenceRefs: outcome.status === 'act' ? (outcome.steeringDecision?.evidenceRefs ?? []) : [],
                },
              });
            }
          } catch (error) {
            // An optional retrieval hint must never cause a retry after successful admission.
            logWarn(
              `[po-wake] failed to save retrieval checkpoint (${error instanceof Error ? error.name : 'UnknownError'})`,
            );
          }
        };
        if (outcome.status === 'act') {
          const verifyFresh = async (): Promise<boolean> => {
            if (!(await isSteeringAllowed())) return false;
            if (steeringRequested) {
              const liveAuth = safeResolveAuthority();
              if (!liveAuth || !intelligenceEngine || !currentPacket) return false;
              const validUntilMs = Date.parse(currentPacket.validUntil);
              if (!Number.isFinite(validUntilMs) || validUntilMs <= now()) return false;
              const refsToCheck = (outcome.steeringDecision?.evidenceRefs ?? collectPacketRefs(currentPacket)).filter(
                (ref) => !hostRefs.has(ref),
              );
              if (refsToCheck.length > 0) {
                const check = await intelligenceEngine.revalidate(refsToCheck, liveAuth, combinedSignal);
                if (!check.valid) return false;
              }
            }
            const act = await mainObserver.observer.activity();
            if (!act.isIdle || act.hasPendingMessages) return false;
            const delta = await mainObserver.observer.readCommittedEntries(outcome.syncedCursor);
            if (delta.cursorInvalidated) return false;
            if (!delta.entries.every((entry) => isExcludedWakeEntry(entry))) return false;
            return isSteeringAllowed();
          };
          let opportunity: WakeOpportunityMetadata | undefined;
          if (steeringRequested && initialAuthority && currentPacket && currentEvidenceRevision !== undefined) {
            let ownerPrincipal: string;
            try {
              ownerPrincipal = canonicalizeWakeOwnerPrincipal(
                initialAuthority.principalIssuer,
                initialAuthority.principalSubject,
              );
            } catch {
              logWarn('[po-wake] failed to canonicalize owner principal');
              return {
                status: 'superseded',
                reason: 'revoked',
                durationMs,
                turnsUsed: outcome.turnsUsed,
                schemaCorrections: outcome.schemaCorrections,
                freshnessRefreshes,
                ...diagnostics,
              };
            }
            const validUntilMs = Date.parse(currentPacket.validUntil);
            const refs = outcome.steeringDecision?.evidenceRefs ?? collectPacketRefs(currentPacket);
            const entityIds =
              refs.length > 0
                ? await Promise.all(
                    refs.map(async (id) => {
                      if (!hostRefs.has(id)) return { namespace: 'evidence', id };
                      // Its place in this list says nothing next time, so the work itself identifies it.
                      const record = dueWork.find((item) => item.id === id)?.record;
                      return {
                        namespace: 'due',
                        id: record
                          ? await digest([record.source, record.deliveryKey ?? [record.title, record.progress ?? '']])
                          : request.row.requestId,
                      };
                    }),
                  )
                : [{ namespace: 'slot', id: request.prompt.slot }];
            // Only what the decision cites counts, so an open request never lets unrelated work skip the gap.
            const cited = new Set(outcome.steeringDecision?.evidenceRefs);
            const ownerRequested = allPacketItems(currentPacket).some(
              ({ id, references }) =>
                cited.has(id) && references.some(({ resourceType }) => resourceType === WAKE_OWNER_REQUEST),
            );
            opportunity = {
              ownerPrincipal,
              ...(ownerRequested ? { ownerRequested } : {}),
              ...(refs.some((ref) => hostRefs.has(ref)) ? { due: true } : {}),
              partitionKey: initialAuthority.partitionKey,
              entityIds,
              window: {
                start: request.row.at,
                ...(Number.isFinite(validUntilMs) ? { end: validUntilMs } : {}),
              },
              proposedOutcome: outcome.steeringDecision?.intent ?? request.prompt.slot,
              evidenceRevision: currentEvidenceRevision,
              eligibleAt: now(),
              ...(Number.isFinite(validUntilMs) ? { expiresAt: validUntilMs } : {}),
            };
          }
          return {
            status: 'act',
            commitCheckpoint,
            decision: outcome.decision,
            syncedCursor: outcome.syncedCursor,
            verifyFresh,
            ...(opportunity ? { opportunity } : {}),
            durationMs,
            turnsUsed: outcome.turnsUsed,
            schemaCorrections: outcome.schemaCorrections,
            freshnessRefreshes,
            ...diagnostics,
          };
        }
        if (outcome.status === 'no-op') {
          return {
            status: 'no-op',
            commitCheckpoint,
            decision: outcome.decision,
            syncedCursor: outcome.syncedCursor,
            durationMs,
            turnsUsed: outcome.turnsUsed,
            schemaCorrections: outcome.schemaCorrections,
            freshnessRefreshes,
            ...diagnostics,
          };
        }
        if (outcome.reason === 'superseded' || outcome.reason === 'revoked' || outcome.reason === 'aborted') {
          return {
            status: 'superseded',
            reason: outcome.reason,
            durationMs,
            turnsUsed: outcome.turnsUsed,
            schemaCorrections: outcome.schemaCorrections,
            freshnessRefreshes,
            ...diagnostics,
          };
        }
        return {
          status: 'unavailable',
          reason: outcome.reason,
          failureStage: outcome.reason === 'provider_error' ? 'provider' : 'evaluation',
          ...(outcome.reason === 'invalid_schema' ? { defer: true } : {}),
          durationMs,
          turnsUsed: outcome.turnsUsed,
          schemaCorrections: outcome.schemaCorrections,
          freshnessRefreshes,
          ...diagnostics,
        };
      } catch (error) {
        const durationMs = Math.max(0, now() - startedAt);
        const freshnessRefreshes = bridge.state().reevaluations;
        // The headless adapter reports missing registry entries at open, before any provider run.
        if (
          failureStage === 'fork_open' &&
          model &&
          error instanceof Error &&
          error.message === 'Ephemeral fork model is unavailable: ' + model.provider + '/' + model.id
        ) {
          return { status: 'unavailable', reason: 'provider_error', failureStage, durationMs, freshnessRefreshes };
        }
        logWarn(
          `[po-wake] wake evaluation failed for ${request.prompt.slot} (${error instanceof Error ? error.name : 'UnknownError'})`,
        );
        return { status: 'unavailable', reason: 'unavailable', failureStage, durationMs, freshnessRefreshes };
      } finally {
        bridge.dispose();
        await fork?.dispose().catch((error: unknown) => {
          logWarn(
            `[po-wake] failed to dispose evaluation fork for ${request.prompt.slot} (${error instanceof Error ? error.name : 'UnknownError'})`,
          );
        });
      }
    });
  };
  const ready = async () => {
    if (!profileRuntime) return;
    const profile = profileRuntime.readSelection();
    const deadline = createDeadline(
      AbortSignal.any([lifetime.signal, profile.signal]),
      PROFILE_RESOLUTION_TIMEOUT_MS,
      invocation,
    );
    try {
      const result = await deadline.within(() => profileRuntime!.ready());
      if (result.status !== 'done') throw new Error(`Wake profile provider readiness ${result.status}.`);
      if (profile.signal.aborted || profile.generation !== profileRuntime!.readSelection().generation)
        throw new Error('The applied profile changed.');
    } finally {
      deadline.dispose();
    }
  };
  const wake = createWake({
    admission: () => admission,
    trustedAssistant: () => root.trustedAssistantSession(owner),
    providers: () => providers,
    session: () => agent?.context.session,
    profile: () => profileRuntime?.readSelection(),
    completion: () => agent?.context,
    planner: async () => expandPlannerTier(await root.planner(), modelTiers),
    timeZone: () => timeZone(),
    telemetry,
    evaluate,
    warn: logWarn,
    owner,
    ...(root.opportunities ? { opportunities: root.opportunities } : {}),
    isBusy: async () => {
      try {
        const state = await root.readExecutionState?.(owner.sessionId);
        return !state || !state.isIdle || state.hasPendingMessages;
      } catch (error) {
        logWarn(
          `[po-wake] could not read whether the session is busy; assuming it is (${error instanceof Error ? error.name : typeof error})`,
        );
        return true;
      }
    },
    isActiveOrWaiting: async () => {
      try {
        const state = await root.readExecutionState?.(owner.sessionId);
        if (!state) return true;
        if (!state.isIdle || state.hasPendingMessages) return true;
        if (state.awaitingInput !== false) return true;
        if (
          typeof state.pendingApprovalCount !== 'number' ||
          !Number.isSafeInteger(state.pendingApprovalCount) ||
          state.pendingApprovalCount !== 0
        ) {
          return true;
        }
        return false;
      } catch {
        return true;
      }
    },
    now,
    requestReconcile: () => {
      backgroundCheck(() => wake.reconcileDeadlines());
    },
    signal: lifetime.signal,
    timer: {
      schedule: (slot, at, preserve) => root.schedule(owner, slot, at, preserve),
      cancel: (slot) => root.cancel(owner, slot),
      planned: () => root.planned(owner),
      deadlines: () => root.deadlines(owner),
      plan: (plan) => root.plan(owner, plan),
      dropModelPlan: () => root.dropModelPlan(owner),
    },
  });
  const check = async (operation: () => Promise<WakeOutcome>) => {
    if (lifetime.signal.aborted || !root.trustedAssistantSession(owner)) return;
    let failed = false;
    try {
      if (admission && !(await admission.authorize())) return;
      await ready();
      if (admission && !(await admission.authorize())) return;
      const outcome = await operation();
      failed = outcome === 'unavailable';
    } catch {
      failed = true;
    }
    // Do not include exception text or nudge content in the notice.
    if (!failed || lifetime.signal.aborted) return;
    try {
      await agent?.context.client.notify({
        body: t('wake.notice.unconfirmed', 'Po could not confirm the assistant wake nudge.'),
        level: 'warning',
      });
    } catch {
      logWarn('[po-wake] could not deliver the wake warning');
    }
  };
  // Reconciliation and profile notifications outlive the request that queued them.
  const backgroundCheck = (operation: () => Promise<WakeOutcome>) => {
    if (lifetime.signal.aborted) return;
    const pending = invocation
      ? invocation.runExit(
          Effect.promise(() => check(operation)),
          { detached: true, signal: lifetime.signal },
        )
      : check(operation);
    void pending.catch(() => logWarn('[po-wake] background check failed'));
  };
  // The scheduler behind `wake.schedule`: only a live assistant session plans its wake.
  const plan: WakePlanner = async (delayMs, prompt, origin) => {
    if (lifetime.signal.aborted || !root.trustedAssistantSession(owner)) return undefined;
    const at = now() + delayMs;
    const profile = profileRuntime?.readSelection().profileName ?? null;
    return { at, written: await root.plan(owner, { at, prompt, origin, profile }) };
  };
  const describe = async () => {
    const saved = await agent?.context.session?.customSnapshot?.(WAKE_OUTCOME_TYPE);
    const data = saved?.entry?.['data'] as Partial<WakeOutcomeEntry> | undefined;
    const wakeSettings = profileRuntime?.readSelection().settings?.wake;
    return describeWake(
      root.trustedAssistantSession(owner),
      wakeSettings,
      await root.deadlines(owner),
      typeof data?.at === 'number' && data.kind
        ? {
            at: data.at,
            kind: data.kind,
            status: String(data.status),
            ...(data.reason && idleReasons.includes(data.reason) ? { reason: data.reason } : {}),
          }
        : undefined,
    );
  };
  // Assistant-only: these mount while the session is an assistant and withdraw when it stops being one.
  const gates: { start: () => (() => void) | undefined; stop?: () => void }[] = [];
  const sync = () => {
    const trustedAssistant = isTrustedAssistant();
    for (const gate of gates) {
      if (trustedAssistant && !gate.stop) gate.stop = gate.start() ?? (() => undefined);
      else if (!trustedAssistant && gate.stop) {
        gate.stop();
        gate.stop = undefined;
      }
    }
  };
  // Each service entry builds `start` over its own context, so a provide stays inside its owning scope.
  const whileTrustedAssistant = (start: () => (() => void) | undefined): (() => void) => {
    const gate: (typeof gates)[number] = { start };
    gates.push(gate);
    sync();
    return () => {
      gate.stop?.();
      gates.splice(gates.indexOf(gate), 1);
    };
  };
  const records: PoWakeRecordsService = {
    register(provider) {
      providers.push(provider);
      return () => {
        const index = providers.indexOf(provider);
        if (index >= 0) providers.splice(index, 1);
      };
    },
    notifyChanged: () => wake.notifyChanged(),
  };
  return {
    value: {
      isTrustedAssistant: () => !!root.trustedAssistantSession(owner),
      read: () =>
        readWakeRecords(
          providers,
          now(),
          resolveWakePeriodBounds(root.trustedAssistantSession(owner), profileRuntime?.readSelection().settings?.wake)
            .maxPeriodMs,
        ),
      translate: t,
      plan,
      describe,
      records,
    },
    services: [
      () => root.watch(owner.sessionId, sync),
      (scope: WakeSessionScope) =>
        whileTrustedAssistant(() => {
          return scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
            const registration = codemode.register(
              NAMESPACE_SOURCE,
              createWakeNamespace({ sessionId: owner.sessionId, plan, now }),
            );
            return () => registration.dispose();
          });
        }),
      (scope: WakeSessionScope) =>
        whileTrustedAssistant(() => {
          const packageResource = scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT) ?? EMPTY_PACKAGE_RESOURCE;
          const skill = agent?.registerResource?.({
            name: 'codemode-how-to-wake',
            description:
              "Plan this trusted assistant session's next wake, one durable private nudge to your future self, through the wake namespace.",
            kind: 'skill',
            pinned: true,
            relations: [
              { kind: 'references', skill: 'codemode-how-to-task', evidence: 'declared' },
              { kind: 'references', skill: 'codemode-how-to-calendar', evidence: 'declared' },
              { kind: 'references', skill: 'help-how-to-profile', evidence: 'declared' },
              // Admitted only in person-created assistant sessions.
              { kind: 'references', skill: 'codemode-how-to-objectives', evidence: 'declared', conditional: true },
            ],
            path: packageResource.path(import.meta.url, WAKE_SKILL_PATH),
            read: () => packageResource.read(import.meta.url, WAKE_SKILL_PATH),
          });
          return () => {
            skill?.dispose();
          };
        }),
      // Help-only and optional; the refresh below reads whichever binding is live.
      (scope: WakeSessionScope) =>
        scope.follow(PO_SELF_IMPROVE_CONTRACT, (service: PoSelfImprove) => {
          selfImprove = service;
          return () => {
            if (selfImprove === service) selfImprove = undefined;
          };
        }),
      // Help-only in any session, assistant or not: the planner choice is host-wide. The host's services are read per
      // call, so a reloaded host's replacement is used.
      (scope: WakeSessionScope) =>
        scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
          if (!agent) return undefined;
          return registerWakeAdmin(
            {
              sessionId: owner.sessionId,
              agent,
              profile: () => profileRuntime?.readSelection(),
              appliedProfile: () =>
                profileRuntime?.readApplied ? profileRuntime.readApplied() : profileRuntime?.readSelection(),
              defaults: () => scope.resolve(PROFILE_ADMIN_CONTRACT)?.wakeDefaults,
              describe,
              planner: {
                read: () => root.planner(),
                write: (settings, expected) => root.setPlanner(settings, expected),
              },
              evaluator: {
                read: () => root.evaluator(),
                write: (settings, expected) => root.setEvaluator(settings, expected),
              },
              load: () => root.load?.(),
              refresh: () => {
                const service = selfImprove;
                return service && (() => service.refresh({ sessionId: owner.sessionId, axes: ['profile'] }));
              },
              translate: t,
            },
            (namespace) => codemode.register(NAMESPACE_SOURCE, namespace),
          );
        }),
      (scope: WakeSessionScope) =>
        scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
          if (!agent) return undefined;
          return registerModelTiers(
            {
              sessionId: owner.sessionId,
              agent,
              service: () => scope.resolve(PO_MODEL_TIERS_CONTRACT),
              store: () => {
                const settings = scope.resolve(PO_MODEL_SETTINGS_CONTRACT);
                const writeTiers = settings?.writeTiers?.bind(settings);
                return settings && writeTiers
                  ? { read: async () => (await settings.read()).tiers, write: writeTiers }
                  : undefined;
              },
              translate: t,
            },
            (namespace) => codemode.register(NAMESPACE_SOURCE, namespace),
          );
        }),
      (scope: WakeSessionScope) =>
        scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
          if (!agent) return undefined;
          return registerPrompts(
            {
              sessionId: owner.sessionId,
              agent,
              service: () => scope.resolve(PO_MODEL_PROMPTS_CONTRACT),
              audit: () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT),
            },
            (namespace) => codemode.register(NAMESPACE_SOURCE, namespace),
          );
        }),
      (scope: WakeSessionScope) => {
        translate = (key, fallback, vars) =>
          scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
          formatMessage(fallback, vars);
        timeZone = () => scope.resolve(PO_PERSON_TIME_ZONE_CONTRACT)?.read()?.timeZone;
        const stopAdmission = scope.follow(WAKE_ADMISSION_CONTRACT, (bound) => {
          admission = bound;
          const detachRefusal = bound.onRefused?.(async () => {
            await agent?.context.client.notify({
              body: t('wake.notice.unauthorized', 'Po could not authorize the assistant wake nudge.'),
              level: 'warning',
            });
          });
          return () => {
            detachRefusal?.();
            if (admission === bound) admission = undefined;
          };
        });
        // Register the wake prompts for prompts.list/read, and keep the service to compose each prompt at build time.
        const stopModelPrompts = scope.follow(PO_MODEL_PROMPTS_CONTRACT, (bound) => {
          modelPrompts = bound;
          const unregister = bound.register(WAKE_PROMPTS);
          return () => {
            unregister();
            if (modelPrompts === bound) modelPrompts = undefined;
          };
        });
        const stopModelTiers = scope.follow(PO_MODEL_TIERS_CONTRACT, (bound) => {
          modelTiers = bound;
          return () => {
            if (modelTiers === bound) modelTiers = undefined;
          };
        });
        const stopFork = scope.follow(PO_EPHEMERAL_FORK_CONTRACT, (bound) => {
          ephemeralFork = bound;
          return () => {
            if (ephemeralFork === bound) ephemeralFork = undefined;
          };
        });
        const stopIntelligenceEngine = scope.follow(PO_INTELLIGENCE_ENGINE_CONTRACT, (bound) => {
          intelligenceEngine = bound;
          return () => {
            if (intelligenceEngine === bound) intelligenceEngine = undefined;
          };
        });
        const stopIntelligenceAuthority = scope.follow(PO_INTELLIGENCE_AUTHORITY_CONTRACT, (bound) => {
          intelligenceAuthority = bound;
          return () => {
            if (intelligenceAuthority === bound) intelligenceAuthority = undefined;
          };
        });
        return () => {
          stopIntelligenceAuthority();
          stopIntelligenceEngine();
          stopFork();
          stopModelTiers();
          stopModelPrompts();
          stopAdmission();
          translate = (_key, fallback, vars) => formatMessage(fallback, vars);
          timeZone = () => undefined;
        };
      },
      (scope: WakeSessionScope) =>
        scope.follow(PROFILE_RUNTIME_CONTRACT, (runtime: ProfileRuntime) => {
          profileRuntime = runtime;
          const applied = (snapshot: ProfileRuntimeSnapshot) => {
            if (profileRuntime !== runtime) return;
            if (lastReady?.runtime === runtime && lastReady.generation === snapshot.generation) return;
            const previous = lastReady;
            const nextWake = snapshot.settings?.wake;
            const hadPrevious = lastReady !== undefined;
            lastReady = {
              runtime,
              generation: snapshot.generation,
              periodMs: nextWake?.periodMs,
              minPeriodMs: nextWake?.minPeriodMs,
              maxPeriodMs: nextWake?.maxPeriodMs,
            };
            const wakeRangeChanged =
              previous?.periodMs !== lastReady.periodMs ||
              previous?.minPeriodMs !== lastReady.minPeriodMs ||
              previous?.maxPeriodMs !== lastReady.maxPeriodMs;
            if (hadPrevious && isTrustedAssistant() && wakeRangeChanged) {
              backgroundCheck(async () => {
                await wake.onProfilePeriodChanged();
                return 'deferred';
              });
            }
          };
          const initial = runtime.readApplied?.();
          if (initial) applied(initial);
          const unsubscribe = runtime.subscribe?.(applied);
          return () => {
            unsubscribe?.();
            if (profileRuntime === runtime) profileRuntime = undefined;
          };
        }),
      () =>
        whileTrustedAssistant(() => {
          wake.resetTurnState();
          if (!agent?.registerHook) return () => wake.resetTurnState();
          const settledHook: PoHeadlessHook<'agent_settled'> = {
            name: 'wake-check-settled-run',
            description:
              'Plan a trusted assistant session’s next wake with a side model or arm a routine, without nudging at settle.',
            event: 'agent_settled',
            stage: 'settle',
            handle: (event) => {
              mainObserver.emit('agent_settled');
              wake.turnEnded();
              return check(() => wake.settled(event));
            },
          };
          const settled = agent.registerHook(settledHook);
          return () => settled.dispose();
        }),
      () =>
        whileTrustedAssistant(() => {
          if (!agent?.registerHook) return undefined;
          const startHook: PoHeadlessHook<'agent_start'> = {
            name: 'wake-withdraw-routine-on-start',
            description: 'Withdraw the routine wake when a run starts and warn if withdrawal fails.',
            event: 'agent_start',
            // A failed withdrawal leaves the routine wake to fire mid-run, which the next settle then handles.
            handle: () => {
              mainObserver.emit('agent_start');
              wake.turnStarted();
              return wake.started().catch(() =>
                agent.context.client.notify({
                  body: t('wake.notice.withdrawFailed', 'Po could not withdraw the routine wake.'),
                  level: 'warning',
                }),
              );
            },
          };
          const messageEndHook: PoHeadlessHook<'message_end'> = {
            name: 'wake-observe-message-end',
            description: 'Notify active wake evaluations when a main session message commits.',
            event: 'message_end',
            handle: () => {
              mainObserver.emit('message_end');
            },
          };
          const started = agent.registerHook(startHook);
          const messageEnd = agent.registerHook(messageEndHook);
          return () => {
            messageEnd.dispose();
            started.dispose();
          };
        }),
      () =>
        whileTrustedAssistant(() => {
          if (!agent?.registerHook) return undefined;
          const detach = root.attach(
            owner.sessionId,
            () => check(() => wake.recover()),
            async (row, current) => {
              if (admission && !(await admission.authorize())) return {};
              await ready();
              if (admission && !(await admission.authorize())) return {};
              return wake.due(row, current);
            },
            async (kind, key, verify) => {
              const authority = admission;
              const token = readProfileToken();
              if (!profileRuntime || !token || (authority && !(await authority.authorize()))) return false;
              await ready();
              const current = async () =>
                (await verify()) && !lifetime.signal.aborted && authority === admission && token === readProfileToken();
              if ((authority && !(await authority.authorize())) || !(await current())) return false;
              const text =
                kind === 'assessment'
                  ? 'Assess one due blocker using current evidence only. Do not perform external actions or repeat uncertain work.'
                  : 'Review newly unblocked work. Recheck authority, approvals and prerequisites before continuing. Resolution is not permission.';
              const message = { type: 'po-wake-recovery', text, display: true };
              const session = agent?.context.session;
              if (!authority && !session?.admitMessage) return false;
              const receipt = authority
                ? await authority.submit(message, key, current)
                : await session!.admitMessage!(message, 'followUp', key);
              if (session && kind === 'assessment')
                await session
                  .appendCustomEntry(WAKE_OUTCOME_TYPE, {
                    at: now(),
                    kind: 'recovery',
                    status: receipt ? 'admitted' : 'refused',
                    reason: receipt ? 'recovery-unverified' : 'recovery-overdue',
                  } satisfies WakeOutcomeEntry)
                  .catch(() => undefined);
              if (authority && !receipt) return false;
              if (!receipt) throw new Error('Missing recovery admission receipt');
              return receipt;
            },
          );
          return () => {
            wake.resetTurnState();
            detach();
          };
        }),
    ],
    onDispose: () => {
      mainObserver.dispose();
      lifetime.abort(new Error(SESSION_DETACHED));
      return telemetry.shutdown();
    },
  };
}
