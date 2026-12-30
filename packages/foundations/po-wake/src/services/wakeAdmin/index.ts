import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { isModelTierName } from '@agimon-ai/po-core/modelTiers';
import type { ThinkingLevel } from '@agimon-ai/po-core/sessionProtocol';
import type { ProfileWakeDefaults } from '@agimon-ai/po-profile';

import {
  EVALUATOR_DEFAULT_MAX_TURNS,
  EVALUATOR_DEFAULT_TIMEOUT_MS,
  EVALUATOR_MAX_MAX_TURNS,
  EVALUATOR_MAX_TIMEOUT_MS,
  EVALUATOR_MIN_MAX_TURNS,
  EVALUATOR_MIN_TIMEOUT_MS,
} from '../../constants/wake';
import { sameEvaluatorSettings } from '../wakeDeadlines';
import type { WakeEvaluatorSettings, WakePlannerSettings } from '../wakeDeadlines/type';
import type { WakeAdminOptions, WakeDefaultsWrite, WakeEvaluatorWrite, WakePlannerWrite } from './type';

const HELP_MODE = PO_HELP_WHEN.state['mode'];
const NOTHING_RAN = 'Nothing ran.';
const PATCH_KEYS = new Set(['period', 'minPeriod', 'maxPeriod', 'prompt']);
const PLANNER_KEYS = new Set(['model', 'thinkingLevel']);
const EVALUATOR_KEYS = new Set(['enabled', 'steeringPacketEnabled', 'maxTurns', 'timeoutMs']);
const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const isThinkingLevel = (value: unknown): value is ThinkingLevel => THINKING_LEVELS.some((level) => level === value);

// po-assistant-terminology: ignore - Wake descriptions retain the period source wire value.
const DECLARATIONS = `type WakeSlot = 'reminder' | 'routine' | 'self' | 'recovery';
interface WakeAdminState {
  planner: { model?: string; thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
  evaluator: { enabled?: boolean; steeringPacketEnabled?: boolean; models?: string[]; model?: string; thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'; maxTurns?: number; timeoutMs?: number };
  /** How wakes keep up on this host since it started. Numbers only. A long longestRunningMs is hung work, not a slow queue. */
  load?: { dueToHandled?: { count: number; medianMs: number; longestMs: number }; deliveredToFinished?: { count: number; medianMs: number; longestMs: number }; waiting: number; longestWaitingMs?: number; running: number; longestRunningMs?: number; mostRunning: number };
  profile: string | null;
  saved: { wake?: { period: string; periodMs: number; minPeriod?: string; minPeriodMs?: number; maxPeriod?: string; maxPeriodMs?: number; prompt?: string }; revision?: string; readOnly: boolean } | null;
  applied: { periodMs: number; minPeriodMs?: number; maxPeriodMs?: number; prompt?: string } | null;
  appliedGeneration: number | null;
  savedMatchesApplied: boolean;
  trustedAssistant: boolean;
  // po-assistant-terminology: ignore - public wake.describe period source value
  period: { ms: number; minMs?: number; maxMs?: number; source: 'bot' | 'profile' | 'default' };
  deadlines: { slot: WakeSlot; at: number; origin?: 'agent' | 'model' }[];
  last?: { at: number; kind: WakeSlot | 'check-in' | 'planner'; status: string };
}
/** Help-only, in any session. read() is open to the main agent; setPlanner, setEvaluator and setProfileDefaults ask the host owner. */
declare const wakeAdmin: {
  /** The host-wide planner and evaluator choices, the saved wake block and its revision, the applied settings, the effective period and where it comes from, and the armed deadlines (slot, time, origin; never message text). */
  read(): Promise<WakeAdminState>;
  /** Change the wake planner model and reasoning for every trusted assistant session on this host, whatever its profile. A key left out keeps its saved value; null removes it, so the planner uses the session model or no reasoning. */
  setPlanner(input: { model?: string | null; thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null }): Promise<{ model?: string; thinkingLevel?: string }>;
  /** Change the proactive wake evaluator settings and budgets for every trusted assistant session on this host. steeringPacketEnabled defaults to enabled (set false to disable steering packets). A key left out keeps its saved value; null removes it so host defaults apply. */
  setEvaluator(input: { enabled?: boolean | null; steeringPacketEnabled?: boolean | null; maxTurns?: number | null; timeoutMs?: number | null }): Promise<{ enabled?: boolean; steeringPacketEnabled?: boolean; maxTurns?: number; timeoutMs?: number }>;
  /** Change the selected profile's check-in period, adaptive minPeriod/maxPeriod bounds, or prompt. A key left out keeps its saved value; null removes it. \`status\` reports whether a refresh was requested (\`saved_refresh_requested\` or \`saved_no_refresh\`); \`active\` stays true when requested. */
  setProfileDefaults(input: { period?: string | null; minPeriod?: string | null; maxPeriod?: string | null; prompt?: string | null }): Promise<{ revision: string; active: boolean; status: 'saved_refresh_requested' | 'saved_no_refresh' }>;
};`;

type Obj = Record<string, unknown>;
type SavedWake = Awaited<ReturnType<ProfileWakeDefaults['read']>>['wake'];
interface WakePatch {
  period?: string | null;
  minPeriod?: string | null;
  maxPeriod?: string | null;
  prompt?: string | null;
}

const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

function optionalText(value: unknown, what: string, min: number, max: number, nullable: boolean) {
  if (value === undefined || (nullable && value === null)) return value as string | null | undefined;
  if (typeof value !== 'string' || value.trim().length < min || value.length > max)
    throw new Error(`${what} must be text of ${min} to ${max} characters. ${NOTHING_RAN}`);
  return value.trim();
}

function parsePatch(args: readonly unknown[]): WakePatch {
  const [input] = args;
  if (
    args.length !== 1 ||
    !isObj(input) ||
    !Object.keys(input).length ||
    Object.keys(input).some((key) => !PATCH_KEYS.has(key))
  )
    throw new Error(`Give one change with any of period, minPeriod, maxPeriod and prompt. ${NOTHING_RAN}`);
  return {
    period: optionalText(input.period, 'period', 1, 32, true),
    minPeriod: optionalText(input.minPeriod, 'minPeriod', 1, 32, true),
    maxPeriod: optionalText(input.maxPeriod, 'maxPeriod', 1, 32, true),
    prompt: optionalText(input.prompt, 'prompt', 1, 4000, true),
  };
}

function parsePlanner(args: readonly unknown[], saved: WakePlannerSettings): WakePlannerSettings {
  const [input] = args;
  if (
    args.length !== 1 ||
    !isObj(input) ||
    !Object.keys(input).length ||
    Object.keys(input).some((key) => !PLANNER_KEYS.has(key))
  )
    throw new Error(`Give one change with any of model and thinkingLevel. ${NOTHING_RAN}`);
  const model = optionalText(input.model, 'model', 3, 256, true);
  if (typeof model === 'string' && !isModelTierName(model) && !/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/u.test(model))
    throw new Error(`model must be a tier (fast, standard, strong) or in provider/model-id form. ${NOTHING_RAN}`);
  const level = input.thinkingLevel;
  if (level !== undefined && level !== null && !isThinkingLevel(level))
    throw new Error(`thinkingLevel must be one of ${THINKING_LEVELS.join(', ')}. ${NOTHING_RAN}`);
  const next = {
    model: model === undefined ? saved.model : (model ?? undefined),
    thinkingLevel: level === undefined ? saved.thinkingLevel : (level ?? undefined),
  };
  return {
    ...(next.model ? { model: next.model } : {}),
    ...(next.thinkingLevel ? { thinkingLevel: next.thinkingLevel } : {}),
  };
}

function parseEvaluator(args: readonly unknown[], saved: WakeEvaluatorSettings): WakeEvaluatorSettings {
  const [input] = args;
  if (
    args.length !== 1 ||
    !isObj(input) ||
    !Object.keys(input).length ||
    Object.keys(input).some((key) => !EVALUATOR_KEYS.has(key))
  )
    throw new Error(
      `Give one change with any of enabled, steeringPacketEnabled, maxTurns and timeoutMs. Wake checks use the host fast model tier (modelTierAdmin). ${NOTHING_RAN}`,
    );
  const enabled = input.enabled;
  if (enabled !== undefined && enabled !== null && typeof enabled !== 'boolean')
    throw new Error(`enabled must be a boolean. ${NOTHING_RAN}`);
  const steeringPacketEnabled = input.steeringPacketEnabled;
  if (
    steeringPacketEnabled !== undefined &&
    steeringPacketEnabled !== null &&
    typeof steeringPacketEnabled !== 'boolean'
  )
    throw new Error(`steeringPacketEnabled must be a boolean. ${NOTHING_RAN}`);
  const maxTurns = input.maxTurns;
  if (
    maxTurns !== undefined &&
    maxTurns !== null &&
    (typeof maxTurns !== 'number' ||
      !Number.isInteger(maxTurns) ||
      maxTurns < EVALUATOR_MIN_MAX_TURNS ||
      maxTurns > EVALUATOR_MAX_MAX_TURNS)
  )
    throw new Error(
      `maxTurns must be an integer between ${EVALUATOR_MIN_MAX_TURNS} and ${EVALUATOR_MAX_MAX_TURNS}. ${NOTHING_RAN}`,
    );
  const timeoutMs = input.timeoutMs;
  if (
    timeoutMs !== undefined &&
    timeoutMs !== null &&
    (typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs < EVALUATOR_MIN_TIMEOUT_MS ||
      timeoutMs > EVALUATOR_MAX_TIMEOUT_MS)
  )
    throw new Error(
      `timeoutMs must be a finite number between ${EVALUATOR_MIN_TIMEOUT_MS} and ${EVALUATOR_MAX_TIMEOUT_MS}. ${NOTHING_RAN}`,
    );
  const next = {
    enabled: enabled === undefined ? saved.enabled : (enabled ?? undefined),
    steeringPacketEnabled:
      steeringPacketEnabled === undefined ? saved.steeringPacketEnabled : (steeringPacketEnabled ?? undefined),
    maxTurns: maxTurns === undefined ? saved.maxTurns : (maxTurns ?? undefined),
    timeoutMs: timeoutMs === undefined ? saved.timeoutMs : (timeoutMs ?? undefined),
  };
  return {
    ...(next.enabled !== undefined ? { enabled: next.enabled } : {}),
    ...(next.steeringPacketEnabled !== undefined ? { steeringPacketEnabled: next.steeringPacketEnabled } : {}),
    ...(next.maxTurns !== undefined ? { maxTurns: next.maxTurns } : {}),
    ...(next.timeoutMs !== undefined ? { timeoutMs: next.timeoutMs } : {}),
  };
}

/** The writer replaces the whole block, so the change is merged into what is saved before it is reviewed. */
function merge(saved: SavedWake, patch: WakePatch): WakeDefaultsWrite['wake'] {
  const period = patch.period === undefined ? saved?.period : (patch.period ?? undefined);
  const minPeriod = patch.minPeriod === undefined ? saved?.minPeriod : (patch.minPeriod ?? undefined);
  const maxPeriod = patch.maxPeriod === undefined ? saved?.maxPeriod : (patch.maxPeriod ?? undefined);
  if (!period && !maxPeriod)
    throw new Error(`This profile has no check-ins yet, so give a period or maxPeriod. ${NOTHING_RAN}`);
  const prompt = patch.prompt === undefined ? saved?.prompt : (patch.prompt ?? undefined);
  return {
    ...(period ? { period } : {}),
    ...(minPeriod ? { minPeriod } : {}),
    ...(maxPeriod ? { maxPeriod } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

/** Help-only wake defaults of the selected profile. Reads run for the main agent; the write asks the host owner. */
export function createWakeAdminNamespace(options: WakeAdminOptions): PoCodemodeNamespace {
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  const { agent } = options;
  const assertEnabled = () => {
    agent.assertActive();
    if (agent.context.selection.state?.['mode']?.includes(HELP_MODE) !== true)
      throw new Error(`wakeAdmin needs Help mode. ${NOTHING_RAN}`);
  };
  const defaults = () => {
    const bound = options.defaults();
    if (!bound) throw new Error(`Profile administration is not available on this host. ${NOTHING_RAN}`);
    return bound;
  };
  const evaluatorStore = () => {
    const bound = options.evaluator;
    if (!bound) throw new Error(`Evaluator administration is not available on this host. ${NOTHING_RAN}`);
    return bound;
  };
  const selected = () => {
    const name = options.profile()?.profileName;
    if (!name) throw new Error(`This session has no profile, so it has no wake defaults to change. ${NOTHING_RAN}`);
    return name;
  };
  // Reads for the review run now, outside any run, so they carry no caller's cancellation.
  const now = { signal: new AbortController().signal };

  const setPlanner: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    resolve: async (args) => {
      assertEnabled();
      const expected = await options.planner.read();
      assertEnabled();
      const write: WakePlannerWrite = { settings: parsePlanner(args, expected), expected };
      return [write];
    },
    describe: async (input, context) => {
      const { settings, expected } = (context?.arguments ?? [input])[0] as WakePlannerWrite;
      assertEnabled();
      const none = t('wake.approval.sessionModel', 'Session model');
      const off = t('wake.approval.none', 'None');
      const change = (before: string | undefined, after: string | undefined, empty: string) =>
        // safety-cap: approval dialog detail value bound
        `${before ?? empty} → ${after ?? empty}`.slice(0, PO_APPROVAL_TEXT_LIMITS.value);
      return {
        source: t('wake.approval.source', 'Wake'),
        // safety-cap: approval dialog title bound
        title: t('wake.approval.plannerTitle', 'Wake planner for every assistant').slice(
          0,
          PO_APPROVAL_TEXT_LIMITS.title,
        ),
        summary: t(
          'wake.approval.plannerSummary',
          'Use this model and reasoning when Po plans the next wake of any assistant on this host, whatever its profile. If the setting changed since it was read, nothing is saved.',
        ),
        details: [
          { label: t('wake.approval.plannerModel', 'Model'), value: change(expected.model, settings.model, none) },
          {
            label: t('wake.approval.thinking', 'Reasoning'),
            value: change(expected.thinkingLevel, settings.thinkingLevel, off),
          },
        ],
      };
    },
  };

  const setEvaluator: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    resolve: async (args) => {
      assertEnabled();
      const expected = await evaluatorStore().read();
      assertEnabled();
      const write: WakeEvaluatorWrite = { settings: parseEvaluator(args, expected), expected };
      return [write];
    },
    describe: async (input, context) => {
      const { settings, expected } = (context?.arguments ?? [input])[0] as WakeEvaluatorWrite;
      assertEnabled();
      const defaultEnabled = t('wake.approval.evaluatorEnabledDefault', 'Default (enabled)');
      const defaultTurns = t('wake.approval.evaluatorTurnsDefault', 'Default ({turns})', {
        turns: EVALUATOR_DEFAULT_MAX_TURNS,
      });
      const defaultTimeout = t('wake.approval.evaluatorTimeoutDefault', 'Default ({timeoutMs}ms)', {
        timeoutMs: EVALUATOR_DEFAULT_TIMEOUT_MS,
      });
      const change = (before: string | undefined, after: string | undefined, empty: string) =>
        // safety-cap: approval dialog detail value bound
        `${before ?? empty} → ${after ?? empty}`.slice(0, PO_APPROVAL_TEXT_LIMITS.value);
      const boolLabel = (value: boolean | undefined) =>
        value === undefined
          ? undefined
          : value
            ? t('wake.approval.enabled', 'Enabled')
            : t('wake.approval.disabled', 'Disabled');
      return {
        source: t('wake.approval.source', 'Wake'),
        // safety-cap: approval dialog title bound
        title: t('wake.approval.evaluatorTitle', 'Wake evaluator for every assistant').slice(
          0,
          PO_APPROVAL_TEXT_LIMITS.title,
        ),
        summary: t(
          'wake.approval.evaluatorSummary',
          'Configure the read-only wake evaluator budgets for every assistant on this host. Its model comes from the host fast model tier. If the setting changed since it was read, nothing is saved.',
        ),
        details: [
          {
            label: t('wake.approval.evaluatorEnabled', 'Enabled'),
            value: change(boolLabel(expected.enabled), boolLabel(settings.enabled), defaultEnabled),
          },
          {
            label: t('wake.approval.evaluatorSteeringPacket', 'Steering packet'),
            value: change(
              boolLabel(expected.steeringPacketEnabled),
              boolLabel(settings.steeringPacketEnabled),
              defaultEnabled,
            ),
          },
          {
            label: t('wake.approval.evaluatorMaxTurns', 'Max turns'),
            value: change(
              expected.maxTurns !== undefined ? String(expected.maxTurns) : undefined,
              settings.maxTurns !== undefined ? String(settings.maxTurns) : undefined,
              defaultTurns,
            ),
          },
          {
            label: t('wake.approval.evaluatorTimeout', 'Timeout (ms)'),
            value: change(
              expected.timeoutMs !== undefined ? `${expected.timeoutMs}ms` : undefined,
              settings.timeoutMs !== undefined ? `${settings.timeoutMs}ms` : undefined,
              defaultTimeout,
            ),
          },
        ],
      };
    },
  };
  const setProfileDefaults: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    resolve: async (args) => {
      assertEnabled();
      const patch = parsePatch(args);
      const profile = selected();
      const saved = await defaults().read(profile, now);
      assertEnabled();
      if (saved.readOnly || !saved.revision)
        throw new Error(`This host cannot save the settings of profile "${profile}". ${NOTHING_RAN}`);
      const previousWake =
        saved.wake === undefined
          ? undefined
          : {
              ...(saved.wake.period === undefined ? {} : { period: saved.wake.period }),
              ...(saved.wake.minPeriod === undefined ? {} : { minPeriod: saved.wake.minPeriod }),
              ...(saved.wake.maxPeriod === undefined ? {} : { maxPeriod: saved.wake.maxPeriod }),
              ...(saved.wake.prompt === undefined ? {} : { prompt: saved.wake.prompt }),
            };
      const write: WakeDefaultsWrite = {
        profile,
        wake: merge(saved.wake, patch),
        ...(previousWake === undefined ? {} : { previousWake }),
        expectedRevision: saved.revision,
      };
      return [write];
    },
    describe: async (input, context) => {
      // Describe what replay will run from the immutable captured write, never re-reading live defaults.
      const { profile, wake, previousWake, expectedRevision } = (context?.arguments ?? [input])[0] as WakeDefaultsWrite;
      assertEnabled();
      const none = t('wake.approval.none', 'None');
      const change = (before: string | undefined, after: string | undefined) =>
        // safety-cap: approval dialog detail value bound
        `${before ?? none} → ${after ?? none}`.slice(0, PO_APPROVAL_TEXT_LIMITS.value);
      return {
        source: t('wake.approval.source', 'Wake'),
        // safety-cap: approval dialog title bound
        title: t('wake.approval.title', 'Check-in defaults: {profile}', { profile }).slice(
          0,
          PO_APPROVAL_TEXT_LIMITS.title,
        ),
        summary: t(
          'wake.approval.summary',
          'Save these check-in defaults for this profile. If they changed since they were read, nothing is saved.',
        ),
        details: [
          // safety-cap: approval dialog detail value bound
          { label: t('wake.approval.profile', 'Profile'), value: profile.slice(0, PO_APPROVAL_TEXT_LIMITS.value) },
          {
            label: t('wake.approval.revision', 'Revision'),
            // safety-cap: approval dialog detail value bound
            value: expectedRevision.slice(0, PO_APPROVAL_TEXT_LIMITS.value),
          },
          { label: t('wake.approval.period', 'Period'), value: change(previousWake?.period, wake.period) },
          ...(previousWake?.minPeriod !== undefined || wake.minPeriod !== undefined
            ? [
                {
                  label: t('wake.approval.minPeriod', 'Min period'),
                  value: change(previousWake?.minPeriod, wake.minPeriod),
                },
              ]
            : []),
          ...(previousWake?.maxPeriod !== undefined || wake.maxPeriod !== undefined
            ? [
                {
                  label: t('wake.approval.maxPeriod', 'Max period'),
                  value: change(previousWake?.maxPeriod, wake.maxPeriod),
                },
              ]
            : []),
          ...(wake.prompt === undefined
            ? [
                {
                  label: t('wake.approval.prompt', 'Prompt'),
                  value: previousWake?.prompt ? t('wake.approval.removed', 'Removed') : none,
                },
              ]
            : previousWake?.prompt !== undefined && previousWake.prompt !== wake.prompt
              ? [
                  {
                    label: t('wake.approval.previousPrompt', 'Previous prompt'),
                    // safety-cap: approval dialog detail value bound
                    value: previousWake.prompt.slice(0, PO_APPROVAL_TEXT_LIMITS.value),
                  },
                ]
              : []),
        ],
        ...(wake.prompt === undefined ? {} : { content: wake.prompt }),
      };
    },
  };

  return {
    name: 'wakeAdmin',
    summary:
      "Help only, in any session. Read why a session wakes when it does, and change the host-wide wake planner model and reasoning, or the selected profile's check-in period and prompt, after host-owner approval.",
    declarations: DECLARATIONS,
    when: PO_HELP_WHEN,
    access: { caller: 'main', effect: 'write', members: { read: { effect: 'read' } } },
    approval: { setPlanner, setEvaluator, setProfileDefaults },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Wake administration belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Wake administration run is disposed.');
        assertEnabled();
        if (run.caller !== 'main') throw new Error('Only the main agent may use wakeAdmin.');
      };
      const detach = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        read: async () => {
          assertAvailable();
          const profile = options.profile();
          const appliedSnapshot = options.appliedProfile ? options.appliedProfile() : profile;
          const name = profile?.profileName;
          const bound = options.defaults();
          const saved = name && bound ? await bound.read(name, { signal: run.signal }) : undefined;
          const description = await options.describe();
          const planner = await options.planner.read();
          const evaluator = options.evaluator ? await options.evaluator.read() : {};
          const load = options.load?.();
          assertAvailable();
          const savedWake = saved?.wake;
          const appliedWake = appliedSnapshot?.settings?.wake;
          const savedMatchesApplied = Boolean(
            appliedSnapshot &&
            name !== undefined &&
            appliedSnapshot.profileName === name &&
            saved !== undefined &&
            (savedWake?.periodMs ?? undefined) === (appliedWake?.periodMs ?? undefined) &&
            (savedWake?.minPeriodMs ?? undefined) === (appliedWake?.minPeriodMs ?? undefined) &&
            (savedWake?.maxPeriodMs ?? undefined) === (appliedWake?.maxPeriodMs ?? undefined) &&
            (savedWake?.prompt ?? undefined) === (appliedWake?.prompt ?? undefined),
          );
          return detach({
            planner,
            evaluator,
            ...(load ? { load } : {}),
            profile: name ?? null,
            saved: saved ?? null,
            applied: appliedWake ?? null,
            appliedGeneration: appliedSnapshot?.generation ?? null,
            savedMatchesApplied,
            ...description,
          });
        },
        setPlanner: async (input: unknown) => {
          assertAvailable();
          if (!run.approvedCall)
            throw new Error(`The wake planner changes only after the owner approves. ${NOTHING_RAN}`);
          const write = input as WakePlannerWrite;
          if (!isObj(write) || !isObj(write.settings) || !isObj(write.expected))
            throw new Error(`Give the reviewed planner change. ${NOTHING_RAN}`);
          const current = await options.planner.read();
          if (current.model !== write.expected.model || current.thinkingLevel !== write.expected.thinkingLevel)
            throw new Error(`The wake planner changed since the review. Read again and propose again. ${NOTHING_RAN}`);
          assertAvailable();
          await options.planner.write(write.settings, write.expected);
          return detach(write.settings);
        },
        setEvaluator: async (input: unknown) => {
          assertAvailable();
          if (!run.approvedCall)
            throw new Error(`The wake evaluator changes only after the owner approves. ${NOTHING_RAN}`);
          const store = evaluatorStore();
          const write = input as WakeEvaluatorWrite;
          if (!isObj(write) || !isObj(write.settings) || !isObj(write.expected))
            throw new Error(`Give the reviewed evaluator change. ${NOTHING_RAN}`);
          const current = await store.read();
          if (!sameEvaluatorSettings(current, write.expected))
            throw new Error(
              `The wake evaluator changed since the review. Read again and propose again. ${NOTHING_RAN}`,
            );
          assertAvailable();
          await store.write(write.settings, write.expected);
          return detach(write.settings);
        },
        // Core binds an approved call as the main caller and replays the merged block the person reviewed.
        setProfileDefaults: async (input: unknown) => {
          assertAvailable();
          if (!run.approvedCall) throw new Error(`Wake defaults change only after the owner approves. ${NOTHING_RAN}`);
          const write = input as WakeDefaultsWrite;
          if (!isObj(write) || typeof write.profile !== 'string' || write.profile !== options.profile()?.profileName)
            throw new Error(`The selected profile changed since the review. ${NOTHING_RAN}`);
          const { revision } = await defaults().write(
            write.profile,
            { wake: write.wake, expectedRevision: write.expectedRevision },
            { signal: run.signal },
          );
          const refresh = options.refresh();
          // Not awaited: the refresh waits for this tool round to end.
          void refresh?.().catch(() =>
            agent.context.client.notify({
              body: t(
                'wake.notice.refreshFailed',
                'Po saved the check-in defaults but could not re-apply the profile.',
              ),
              level: 'warning',
            }),
          );
          return {
            revision,
            active: refresh !== undefined,
            status: refresh !== undefined ? 'saved_refresh_requested' : 'saved_no_refresh',
          };
        },
      });
    },
  };
}

/** Registers wakeAdmin once; the registry turns it on only while Help mode matches. */
export function registerWakeAdmin(
  options: WakeAdminOptions,
  register: (namespace: PoCodemodeNamespace) => { dispose(): void },
): () => void {
  const registration = register(createWakeAdminNamespace(options));
  return () => registration.dispose();
}
