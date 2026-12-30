import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '@agimon-ai/po-core/contextContributions';
import {
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessModelSettings,
  type PoHeadlessResource,
  PO_PLAN_WHEN,
} from '@agimon-ai/po-core/headless';
import {
  buildPlanEntryMetadata,
  type PlanEntryEvent,
  type PoHeadlessToolResult,
  type PoPlanContextSnapshot,
} from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { parseModelChoice, PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { PO_SESSION_TEMP_DIR, type FileSystem, type PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  defineServiceContract,
  EMPTY_PACKAGE_RESOURCE,
  type PoPackageResource,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import {
  createModeCatalogClient,
  defineMode,
  PO_MODE_CATALOG_CONTRACT,
  type ModeOwner,
  type ModeState,
  registerServerModes,
} from '@agimon-ai/po-mode';
import { Effect, Result, Semaphore, type Path } from 'effect';

import { writePlanParameters } from '../../schemas/mcpTools';
import { resolvePlanningPlansDirectory } from '../../schemas/plan/config';
import {
  buildCustomPlanningPrompt,
  buildFlavorPlanningPrompt,
  buildPlanModeBasePrompt,
  type PlanHostCapabilities,
} from '../../services/prompts';
import {
  EXIT_PLAN_DECISION,
  PLAN_SAVE_STATUS_KEY,
  PLAN_STATUS_KEY,
  PLAN_STATUS_UNAVAILABLE,
  formatPlanStatus,
  planStampOf,
} from '../../types/planApi';
import type { PlanModeEntry } from '../../types/planModes';
import { PO_SUBAGENT_POLICY_CONTRACT, type SubagentPolicy, type SubagentPolicyHandle } from '../optionalTeamServices';
import { bindPlanAdmin } from '../planAdminNamespace';
import {
  formatPlanDecisions,
  planDecisionsDigest,
  planDecisionsViewEffect,
  readPlanDecisionsEffect,
  recordPlanDecisionEffect,
} from '../planDecisions';
import { extractPlanDefinitionOfDone, type PlanDefinitionOfDone } from '../planDefinitionOfDone';
import { planIo, runPlan, type PlanInvocation, planRefusal } from '../planEffects';
import { readPlanBytesEffect, writeNewPlanFileEffect } from '../planFiles';
import { modePrograms } from '../planModes';
import type { PlanModes, PlanModesRuntime } from '../planModes/type';
import { createPlanNamespace, PLAN_NAMESPACE_TOOLS, type PlanNamespaceOptions } from '../planNamespace';
import { PlanPointerService } from '../planPointer';
import { isAllowedTemporaryCanvasPathEffect, isAllowedTempPathEffect } from '../planTempBoundary';
import { WorkspaceEngine, planReview } from '../workspaceEngine';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

interface PlanArtifactStorage {
  rootForSession(
    sessionId: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
}
/** The slice of po-artifact's `po/artifacts` storage Plan reads to place plans beside session artifacts. */
const PLAN_ARTIFACT_CONTRACT = defineServiceContract<PlanArtifactStorage>()('po/artifacts', {
  scope: 'host',
  description: 'Session artifact storage; Plan saves plans under the session artifact root when it is bound.',
});

/** What the plan session reads from its level: optional services at use time, and ones it follows. */
export type PlanServerScope = Pick<PoServerScopeService, 'follow' | 'resolve'>;

const WRITE_PLAN_TOOL = 'write_plan';
const COMPLETE_PLAN_TOOL = 'complete_plan';
const RECORD_PLAN_DECISION_TOOL = 'record_plan_decision';
const PLAN_DECISIONS_TOOL = 'plan_decisions';
/** Calls whose visible text before them is the plan write_plan saves: the tool itself, or exec running plan.writePlan. */
const PLAN_SAVE_CALLS = [WRITE_PLAN_TOOL, 'exec'];
const PLAN_MODE_ID = 'plan';
const PLAN_MODEL_SNAPSHOT = 'plan-server-model-snapshot';
const PLAN_FLAVOR_SNAPSHOT = 'plan-server-flavor';
const PLAN_DOCUMENT = 'plan-document';
const PLAN_REVIEW_CHANGED =
  'The saved plan changed or is no longer active. Stay in Plan mode and request a fresh review.';
const PLAN_REVIEW_PIN_SCHEMA = {
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    path: { type: 'string' },
    revision: { type: 'string' },
    /** Digest of the plan's decision records; absent when the plan has none. */
    decisions: { type: 'string' },
    /** Present and true when po-task was active, so its tracked-task criterion was shown. */
    taskTracking: { type: 'boolean' },
  },
  required: ['sessionId', 'path', 'revision'],
  additionalProperties: false,
} as const;
const PLAN_STATE_NOTE = 'po-plan-mode-state';
function planStateNote(active: boolean): string {
  const text = active
    ? 'Plan mode is ON. Earlier implementation approval does not apply. Keep workspace and session artifact files read-only; scratch files and temporary:<path>.canvas.json boards are allowed only in the session temporary folder. Stop your own earlier runners and cancel any implementation tasks you delegated. Save the plan and request explicit approval before implementing.'
    : 'Plan mode is OFF. Plan tool limits no longer apply. This notice does not grant implementation approval.';
  return `<system-reminder>\n${text}\n</system-reminder>`;
}
const PLAN_NATIVE_READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
/** The code-mode carrier pair is gated per member inside exec, so its own undeclared effect never blocks it. */
const PLAN_CARRIER_TOOLS = new Set(['discover', 'exec', 'run_script']);
/**
 * What Plan does with a call whose effect the host could not resolve. 'observe' allows it with a note; 'enforce'
 * blocks it fail-closed now that built-in namespaces and tools declare effects. PO_PLAN_UNDECLARED_EFFECT=observe in
 * the session environment reverts to the note.
 */
export const PLAN_UNDECLARED_EFFECT_POLICY: 'observe' | 'enforce' = 'enforce';
const PLAN_UNDECLARED_EFFECT_ENV = 'PO_PLAN_UNDECLARED_EFFECT';
function undeclaredEffectPolicy(environment: Readonly<Record<string, string | undefined>> | undefined) {
  const value = environment?.[PLAN_UNDECLARED_EFFECT_ENV];
  return value === 'observe' || value === 'enforce' ? value : PLAN_UNDECLARED_EFFECT_POLICY;
}
const CANVAS_EXPORT_IMAGE_KEYS = new Set([
  'path',
  'area',
  'nodeIds',
  'padding',
  'scale',
  'theme',
  'outputPath',
  'overwrite',
]);
const OBSERVED_PLACEHOLDER_PREFIX = '[operation:';

/** Names the refused write or edit call so the agent knows why Plan mode blocked it. */
function planOperationBlock(name?: string, tempDir?: string) {
  if (name === 'write' || name === 'edit' || name === 'files.write' || name === 'files.edit') {
    const reason = tempDir
      ? `Refused by Plan mode: ${name} is limited to the session temporary folder (${tempDir}) while planning. Workspace and session artifact files are read-only; save the plan and request approval to exit before implementing.`
      : `Refused by Plan mode: ${name} is unavailable while planning because no session temporary folder is configured. Save the plan and request approval to exit before implementing.`;
    return { block: { code: 'plan/read-only', reason } };
  }
  if (name?.startsWith('fs.')) {
    const reason = tempDir
      ? `Refused by Plan mode: ${name} is limited to the session temporary folder (${tempDir}) while planning. Workspace and session artifact files are read-only; save the plan and request approval to exit before implementing.`
      : `Refused by Plan mode: ${name} is unavailable while planning because no session temporary folder is configured. Save the plan and request approval to exit before implementing.`;
    return { block: { code: 'plan/read-only', reason } };
  }
  if (name?.startsWith('canvas.')) {
    const reason = tempDir
      ? `Refused by Plan mode: ${name} may only write temporary:<path>.canvas.json boards (and temporary:<path>.png for canvas.exportImage) while planning. Save the plan and request approval to exit before implementing.`
      : `Refused by Plan mode: ${name} is unavailable while planning because no session temporary folder is configured. Save the plan and request approval to exit before implementing.`;
    return { block: { code: 'plan/read-only', reason } };
  }
  return {
    block: {
      code: 'plan/read-only',
      reason: `Refused by Plan mode: ${name ?? 'this call'} could not be verified as read-only while planning. Save the plan and request approval to exit before implementing.`,
    },
  };
}
const BUILT_IN_FLAVORS = ['normal'] as const;
type BuiltInFlavor = (typeof BUILT_IN_FLAVORS)[number];
const isBuiltIn = (flavor: string): flavor is BuiltInFlavor => (BUILT_IN_FLAVORS as readonly string[]).includes(flavor);
/** po-mode's label and detail limits. */
const CHOICE_LABEL_MAX = 48;
const MODE_DETAIL_MAX = 160;
/** This host supports UI review without narrated decisions. */
export const PLAN_SERVER_CAPABILITIES: PlanHostCapabilities = {
  completePlanTakesDecision: false,
  narratesReview: false,
};
const PLAN_PACKAGE = '@agimon-ai/po-plan';
const PLAN_SUBAGENT_POLICY_OWNER = PLAN_PACKAGE;
const PLAN_SUBAGENT_POLICY: SubagentPolicy = {
  owner: PLAN_SUBAGENT_POLICY_OWNER,
  allowedTools: ['read', 'grep', 'find', 'ls'],
  effects: ['read', 'session'],
  allowMcpTools: false,
  denyExtensions: true,
};

function serverPlanSubagentPolicy(host: PoHeadlessHostService): (scope: PlanServerScope) => () => void {
  return (scope) =>
    scope.follow(PO_SUBAGENT_POLICY_CONTRACT, (service) => {
      let handle: SubagentPolicyHandle | undefined;
      const sync = (): void => {
        if (modeSelected(host)) {
          if (handle) handle.update(PLAN_SUBAGENT_POLICY);
          else handle = service.register(PLAN_SUBAGENT_POLICY);
        } else {
          handle?.dispose();
          handle = undefined;
        }
      };
      sync();
      const stop = host.subscribeSelection(sync);
      return () => {
        stop();
        handle?.dispose();
      };
    });
}

/**
 * Offers the `plan` namespace while Plan is selected and withdraws the direct write_plan tool for the
 * same span, both through a declarative `when`. complete_plan stays a direct tool so the agent always
 * sees how to exit. Without code mode nothing is registered and the direct tools stay.
 */
function serverPlanNamespace(
  host: PoHeadlessHostService,
  execute: PlanNamespaceOptions['execute'],
): (scope: PlanServerScope) => () => void {
  return (scope) =>
    scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const registration = codemode.register('@agimon-ai/po-plan', {
        ...createPlanNamespace({ sessionId: host.context.sessionId, active: () => modeSelected(host), execute }),
        when: PO_PLAN_WHEN,
        access: { caller: 'main', effect: 'session' },
      });
      const restriction = host.registerToolRestriction({
        excludedTools: Object.values(PLAN_NAMESPACE_TOOLS),
        reason: 'superseded',
        localOnly: true,
        when: PO_PLAN_WHEN,
      });
      return () => {
        restriction.dispose();
        registration.dispose();
      };
    });
}

function modeSelected(host: PoHeadlessHostService): boolean {
  return (host.context.selection.state?.['mode'] ?? []).includes(PLAN_MODE_ID);
}

function output(value: unknown, isError = false): PoHeadlessToolResult {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    details: value,
    ...(isError ? { isError: true } : {}),
  };
}

/** Registers the plan mode with the session catalog while one is bound; withdrawn when the catalog goes away. */
function serverPlanModes(host: PoHeadlessHostService, owner: ModeOwner): (scope: PlanServerScope) => () => void {
  return (scope) =>
    scope.follow(PO_MODE_CATALOG_CONTRACT, (catalog) => registerServerModes(host, catalog, [owner], PLAN_PACKAGE));
}

export interface PlanServerSession {
  readonly tools: Parameters<PoHeadlessHostService['registerTool']>[0][];
  readonly hooks: readonly [
    PoHeadlessHook<'before_agent_start'>,
    PoHeadlessHook<'session_start'>,
    PoHeadlessHook<'context'>,
    PoHeadlessHook<'operation_before'>,
  ];
  readonly resources: readonly PoHeadlessResource[];
  /** Binds the session to its level's services; the returned stop releases every binding. */
  mount(scope: PlanServerScope): () => Promise<void>;
  /** Whether Plan mode is active, its flavor and the current plan path, for tagging writes with their origin. */
  contextSnapshot(): PoPlanContextSnapshot;
}

export function createPlanServerSession(
  host: PoHeadlessHostService,
  options: {
    path: Path.Path;
    invocation?: PlanInvocation;
    guardedFiles?: PoGuardedFiles;
    homeDirectory?: string;
    fileSystem?: FileSystem;
    /** Custom plan modes. Absent on a host without files: only the built-ins are offered. */
    planModes?: { readonly service: () => PlanModes; readonly runtime: PlanModesRuntime };
    packageResource?: PoPackageResource;
  },
): PlanServerSession {
  const { path } = options;
  const packageResource = options.packageResource ?? EMPTY_PACKAGE_RESOURCE;
  /** The level this session is mounted at; optional services are read from it at use time. */
  let mounted: PlanServerScope | undefined;
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    mounted?.resolve(PO_LANG_CONTRACT)?.t(mounted.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    formatMessage(fallback, vars);
  /** `normal` or a custom mode id. */
  let flavor = 'normal';
  /** Path of the newest plan document this session wrote, for the Plan context snapshot. */
  let lastPlanPath: string | undefined;
  /** History metadata of a durable Plan write, tagged `mode:plan` and `plan:<flavor>`. */
  const planMetadata = (event: PlanEntryEvent, extra: { path?: string; title?: string } = {}) => ({
    metadata: buildPlanEntryMetadata({ event, flavor, ...extra, modes: host.context.selection.state?.['mode'] ?? [] }),
  });
  let customModes: readonly PlanModeEntry[] = [];
  /** Why the custom list could not be read; while set, a missing mode is not treated as deleted. */
  let modesError: string | undefined;
  /** The active custom mode as last read, so a read failure does not drop its brief. */
  let activeCustom: PlanModeEntry | undefined;
  /** Said once in the mode detail after a deleted mode fell back to normal. */
  let fallbackNotice: string | undefined;
  let modeOwner: ModeOwner | undefined;
  const selected = (): boolean => modeSelected(host);
  let noteVersion = 0;
  let deliveredNote = 0;
  let lastNoteState = false;
  let projectedNote: { version: number; active: boolean; index: number; anchor: number; timestamp: number } | undefined;
  const notes = Semaphore.makeUnsafe(1);
  const transitions = Semaphore.makeUnsafe(1);
  const run = <A, E>(program: Effect.Effect<A, E>, signal?: AbortSignal) =>
    runPlan(program, options.invocation, signal);
  const configService = () => mounted?.resolve(PO_CONFIG_CONTRACT);
  const artifactStorage = () => mounted?.resolve(PLAN_ARTIFACT_CONTRACT);
  // An approved plan runs as a Goal, so the checker keeps the session going until every step is verified.
  const startPlanGoal = Effect.fnUntraced(function* (planPath: string, revision: string, criteria: readonly string[]) {
    const modeCatalog = mounted?.resolve(PO_MODE_CATALOG_CONTRACT);
    const goal = modeCatalog
      ?.list()
      .find(({ descriptor }) => descriptor.source === GOAL_MODE_SOURCE && descriptor.id === GOAL_MODE_ID);
    // No Goal plugin, or a goal already tracks this session: nothing to start.
    if (!modeCatalog || !goal || goal.state.activation === 'active') return;
    yield* planIo(() =>
      createModeCatalogClient(modeCatalog).invoke(
        {
          source: goal.descriptor.source,
          id: goal.descriptor.id,
          ownerGeneration: goal.ownerGeneration,
          registrationId: goal.registrationId,
        },
        'start',
        {
          objective: planGoalObjective(planPath, revision),
          ...(criteria.length ? { definitionOfDone: criteria.join('\n') } : {}),
        },
      ),
    );
  });
  const planningConfig = () => configService()?.getSnapshot().settings.modes?.planning;
  // One resolution for both the prompt and write_plan.
  const plansDirectory = Effect.fnUntraced(function* () {
    const storage = artifactStorage();
    const root = storage
      ? yield* planIo(() => storage.rootForSession(host.context.sessionId, host.context.environment))
      : undefined;
    if (root !== undefined) return path.join(root, 'plans');
    if (options.homeDirectory === undefined) throw new Error('Po needs a home directory to choose the plans folder.');
    return resolvePlanningPlansDirectory(
      planningConfig()?.plansDirectory,
      host.context.repoRoot,
      options.homeDirectory,
      path,
    );
  });
  const pointers =
    options.homeDirectory === undefined
      ? undefined
      : new PlanPointerService({
          path,
          invocation: options.invocation,
          guardedFiles: options.guardedFiles,
          env: host.context.environment,
          homeDirectory: options.homeDirectory,
          fileSystem: options.fileSystem,
        });
  /**
   * The activity group's line, and the pointer its panel reads.
   *
   * A cockpit drives this server plugin and never the Pi runtime, so both were written
   * only on the Pi side: the group never appeared, and when it did its panel
   * had no pointer to answer from.
   */
  let confirmedPlan = false;
  const announcePlanDocument = Effect.fnUntraced(function* (filePath: string, title: string, writtenAt: string) {
    const status = formatPlanStatus(title, planStampOf(writtenAt));
    const pointer = pointers
      ? yield* Effect.result(pointers.writeEffect(host.context.sessionId, { path: filePath, title, writtenAt }))
      : Result.fail(planRefusal('Plan pointers require the host-admitted home directory.'));
    if (Result.isFailure(pointer)) {
      // The document was written, but the panel still points to the last confirmed revision.
      if (!confirmedPlan) host.context.client.setStatus(PLAN_STATUS_KEY, PLAN_STATUS_UNAVAILABLE);
      host.context.client.setStatus(PLAN_SAVE_STATUS_KEY, 'failed');
      return;
    }
    confirmedPlan = true;
    host.context.client.setStatus(PLAN_STATUS_KEY, status);
    host.context.client.setStatus(PLAN_SAVE_STATUS_KEY, undefined);
  });
  const modeState = (): ModeState => {
    const active = selected();
    return {
      activation: active ? 'active' : 'inactive',
      condition: 'ready',
      ...(active ? { detail: modeDetail(), modelContextVariant: flavor } : {}),
      actions: [
        {
          id: 'activate',
          enabled: true,
          suggestions: [{ parameter: 'flavor', closed: true, choices: flavorChoices() }],
        },
        {
          id: 'deactivate',
          enabled: active,
          ...(active ? {} : { disabledReason: 'Plan mode is inactive.' }),
        },
      ],
    };
  };
  const publishMode = (): void => modeOwner?.publish();
  const flavorLabel = (): string =>
    flavor === 'normal' ? t('mode.plan.normal', 'Normal') : (activeCustom?.label ?? flavor);
  const modeDetail = (): string => {
    const notice = fallbackNotice ?? (modesError && !isBuiltIn(flavor) && !activeCustom ? modesError : undefined);
    const detail = `${flavorLabel()} - read only${notice ? `; ${notice}` : ''}`;
    // safety-cap: UI mode detail label bound
    return detail.length > MODE_DETAIL_MAX ? `${detail.slice(0, MODE_DETAIL_MAX - 1)}…` : detail;
  };
  /** Workspace modes say so, where the label has room: their brief comes from the repository. */
  const choiceLabel = (mode: PlanModeEntry): string => {
    const marked = `${mode.label} (${t('plan.mode.workspace', 'workspace')})`;
    return mode.scope === 'workspace' && marked.length <= CHOICE_LABEL_MAX ? marked : mode.label;
  };
  const flavorChoices = () => [
    { label: t('mode.plan.normal', 'Normal'), value: 'normal' },
    ...customModes.map((mode) => ({ label: choiceLabel(mode), value: mode.id })),
  ];
  /**
   * Rereads the shared list (served from memory until a write or reload) and republishes the picker. A
   * custom mode that no longer exists falls back to normal, still in Plan mode; an unreadable list never does.
   */
  const loadModes = Effect.fnUntraced(function* () {
    const modes = options.planModes;
    if (!modes) return;
    const view = yield* modePrograms(modes.service()).view(modes.runtime);
    customModes = view.modes;
    modesError = view.error;
    if (!isBuiltIn(flavor)) {
      const current = customModes.find((mode) => mode.id === flavor);
      if (current) activeCustom = current;
      else if (view.error === undefined) {
        const removed = activeCustom?.label ?? flavor;
        flavor = 'normal';
        activeCustom = undefined;
        fallbackNotice = t('plan.mode.removed', '{mode} was removed, so this session plans as normal', {
          mode: removed,
        });
        if (selected()) yield* planIo(() => host.context.session.appendCustomEntry(PLAN_FLAVOR_SNAPSHOT, { flavor }));
      }
    }
    publishMode();
  });
  /** The requested flavor, checked against the current list. */
  const resolveFlavor = Effect.fnUntraced(function* (requested: unknown) {
    if (typeof requested !== 'string') throw new Error('A valid plan flavor is required.');
    if (isBuiltIn(requested)) return requested;
    yield* loadModes();
    const mode = customModes.find((candidate) => candidate.id === requested);
    if (mode) return requested;
    if (modesError) throw new Error(`The custom plan modes could not be read: ${modesError}`);
    throw new Error('A valid plan flavor is required.');
  });
  // Only apply defaults that survived the coordinator's explicit overrides.
  type SamplerTarget = { model?: string[]; thinking?: string[] };
  const ownedSettings = (settings: Partial<PoHeadlessModelSettings>, target?: SamplerTarget) => ({
    ...(!target || target.model ? { model: settings.model } : {}),
    ...(!target || target.thinking ? { thinkingLevel: settings.thinkingLevel } : {}),
  });
  /** Restores the pre-plan model. Returns a warning when that model can no longer be applied. */
  const restoreModel = Effect.fnUntraced(function* (data: unknown, clear = true, target?: SamplerTarget) {
    const session = host.context.session;
    if (data === undefined || data === null) return undefined;
    if (
      typeof data !== 'object' ||
      !('thinkingLevel' in data) ||
      !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(data.thinkingLevel))
    )
      throw new Error('The saved planning model settings are invalid.');
    if (!session.setModelSettings) throw new Error('This session cannot restore its model settings.');
    let warning: string | undefined;
    const settings = ownedSettings(data as PoHeadlessModelSettings, target);
    const restored = yield* Effect.result(
      planIo(async () => {
        if (settings.model || settings.thinkingLevel) await session.setModelSettings!(settings);
      }),
    );
    if (Result.isFailure(restored)) {
      const error = restored.failure;
      // The pre-plan model can disappear (credentials removed, provider gone). Leaving the
      // snapshot would make every exit attempt fail and trap the session in plan mode.
      warning = `The previous model could not be restored (${error instanceof Error ? error.message : String(error)}). Choose a model to continue.`;
    }
    if (clear) yield* planIo(() => session.appendCustomEntry(PLAN_MODEL_SNAPSHOT, null));
    return warning;
  });
  const resolvePlanningSettings = Effect.fnUntraced(function* (
    previous: PoHeadlessModelSettings,
    config: NonNullable<NonNullable<ReturnType<typeof planningConfig>>['main']>,
    warn = true,
  ) {
    const settings: Partial<PoHeadlessModelSettings> = {};
    const parsed = parseModelChoice(config.model);
    if (parsed?.kind === 'tier') {
      const tiers = mounted?.resolve(PO_MODEL_TIERS_CONTRACT);
      const resolved = tiers
        ? yield* Effect.result(
            planIo(() => tiers.resolve({ consumer: 'po-plan', tier: parsed.tier, session: 'never' })),
          )
        : undefined;
      const choice = resolved && Result.isSuccess(resolved) ? resolved.success.choices[0] : undefined;
      if (choice) {
        const separator = choice.model.indexOf('/');
        const provider = separator > 0 ? choice.model.slice(0, separator) : previous.model?.provider;
        if (provider) {
          settings.model = { provider, id: separator > 0 ? choice.model.slice(separator + 1) : choice.model };
        }
        const thinking = config.thinking ?? choice.thinking;
        if (thinking) settings.thinkingLevel = thinking;
      } else {
        if (warn) {
          yield* Effect.logWarning(
            `po-plan: could not resolve model tier "${parsed.tier}"; keeping the session model.`,
            ...(resolved && Result.isFailure(resolved) ? [resolved.failure] : []),
          );
        }
        if (config.thinking) settings.thinkingLevel = config.thinking;
      }
      return settings;
    }
    if (config.model) {
      const separator = config.model.indexOf('/');
      const provider = separator > 0 ? config.model.slice(0, separator) : previous.model?.provider;
      if (!provider) throw new Error('The planning model needs a provider.');
      settings.model = { provider, id: separator > 0 ? config.model.slice(separator + 1) : config.model };
    }
    if (config.thinking) settings.thinkingLevel = config.thinking;
    return settings;
  });
  const selectPlan = Effect.fnUntraced(function* (
    enabled: boolean,
    nextFlavor = flavor,
    beforeChange?: () => Effect.Effect<unknown, Error>,
    target?: SamplerTarget,
  ) {
    let warning: string | undefined;
    const wasEnabled = selected();
    let rollback: PoHeadlessModelSettings | undefined;
    let clearSnapshot = false;
    const session = host.context.session;
    if (enabled && !wasEnabled) {
      const config = planningConfig()?.main;
      if (config?.model || config?.thinking) {
        if (!session.readModelSettings || !session.setModelSettings)
          throw new Error('This session cannot apply planning model settings.');
        const previous = yield* planIo(() => session.readModelSettings!());
        const resolved = yield* resolvePlanningSettings(previous, config);
        if (resolved.model || resolved.thinkingLevel) {
          const settings = ownedSettings(resolved, target);
          yield* planIo(() => session.appendCustomEntry(PLAN_MODEL_SNAPSHOT, previous));
          rollback = previous;
          const applied = yield* Effect.result(
            planIo(async () => {
              if (settings.model || settings.thinkingLevel) await session.setModelSettings!(settings);
            }),
          );
          if (Result.isFailure(applied)) {
            yield* planIo(() => session.setModelSettings!(previous));
            yield* planIo(() => session.appendCustomEntry(PLAN_MODEL_SNAPSHOT, null));
            return yield* Effect.fail(applied.failure);
          }
        }
      }
    } else if (!enabled && wasEnabled) {
      const data = yield* latestEntry(PLAN_MODEL_SNAPSHOT);
      if (data != null) {
        if (session.readModelSettings) rollback = yield* planIo(() => session.readModelSettings!());
        warning = yield* restoreModel(data, false, target);
        clearSnapshot = true;
      }
    }
    // The pre-plan snapshot remains authoritative until selection commits. A
    // rejected/stale guard must restore the active planner, not lose that snapshot.
    yield* Effect.gen(function* () {
      // Coordinated switches cannot claim a successful checkpointed change with the wrong model.
      if (beforeChange && warning) return yield* Effect.fail(planRefusal(warning));
      if (beforeChange) yield* beforeChange();
      const modes = (host.context.selection.state?.['mode'] ?? []).filter((mode) => mode !== PLAN_MODE_ID);
      yield* planIo(() =>
        host.changeSelection({
          axis: 'state',
          key: 'mode',
          values: enabled ? [...modes, PLAN_MODE_ID] : modes,
        }),
      );
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          const prior = rollback;
          if (!prior || selected() !== wasEnabled || !session.setModelSettings) return;
          yield* planIo(() => session.setModelSettings!(prior));
          if (enabled) yield* planIo(() => session.appendCustomEntry(PLAN_MODEL_SNAPSHOT, null));
        }).pipe(Effect.orDie),
      ),
    );
    if (clearSnapshot) yield* planIo(() => session.appendCustomEntry(PLAN_MODEL_SNAPSHOT, null));
    if (nextFlavor !== flavor) fallbackNotice = undefined;
    flavor = nextFlavor;
    activeCustom = customModes.find((mode) => mode.id === flavor);
    // Persisted because the mode survives a server restart while this local does not, and
    // the prompt is built from it. Without this a restored custom-mode session silently plans as normal.
    yield* planIo(() => session.appendCustomEntry(PLAN_FLAVOR_SNAPSHOT, enabled ? { flavor } : null));
    if (wasEnabled !== enabled) noteVersion += 1;
    publishMode();
    return warning;
  });

  /** Newest value for a custom entry type, or undefined when none was recorded. */
  const latestEntry = Effect.fnUntraced(function* (customType: string) {
    const snapshot = yield* planIo(
      () => host.context.session.customSnapshot?.(customType) ?? Promise.resolve(undefined),
    );
    return snapshot?.available ? snapshot.entry?.data : undefined;
  });

  const readReview = Effect.fnUntraced(function* () {
    if (!selected()) return yield* Effect.fail(planRefusal(PLAN_REVIEW_CHANGED));
    if (host.context.selection.state?.['mode']?.includes(PO_VOICE_AUTO_MODE_ID))
      return yield* Effect.fail(
        planRefusal('Plan review is unavailable during autonomous Voice. Wait for explicit user direction.'),
      );
    const sessionId = host.context.sessionId;
    const planPath = planDocumentPath(yield* latestEntry(PLAN_DOCUMENT));
    if (!planPath) return yield* Effect.fail(planRefusal('Save a plan before requesting implementation approval.'));
    const limit = PO_APPROVAL_TEXT_LIMITS.content;
    const maxBytes = limit * 3;
    const raw = yield* readPlanBytesEffect(
      planPath,
      maxBytes,
      options.fileSystem,
      options.guardedFiles ?? (options.invocation ? null : undefined),
    );
    if (raw.length > maxBytes)
      return yield* Effect.fail(
        planRefusal('The saved plan is too large to review in full. Save a shorter plan and request approval again.'),
      );
    const planText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw);
    if (planText.length > limit)
      return yield* Effect.fail(
        planRefusal('The saved plan is too large to review in full. Save a shorter plan and request approval again.'),
      );
    const encoded = new TextEncoder().encode(planText);
    if (!planText.trim() || encoded.length !== raw.length || !encoded.every((byte, i) => byte === raw[i]))
      return yield* Effect.fail(planRefusal('The saved plan must contain nonempty UTF-8 Markdown.'));
    // A new save can replace the current document while reading the previous file.
    if (planDocumentPath(yield* latestEntry(PLAN_DOCUMENT)) !== planPath || !selected())
      return yield* Effect.fail(planRefusal(PLAN_REVIEW_CHANGED));
    const revision = sha256(raw);
    // Decisions are pinned with the text: the card shows the ones in force and the pin carries their digest.
    const decisionRecords = yield* readPlanDecisionsEffect(
      planPath,
      options.fileSystem,
      options.guardedFiles ?? (options.invocation ? null : undefined),
    );
    const decisions = planDecisionsDigest(decisionRecords);
    // The Definition of Done comes from the raw plan text only, so decision text cannot add criteria.
    const taskTracking = hasTaskTracking(host);
    const prepare = mounted?.resolve(WorkspaceEngine)?.planReview ?? planReview;
    const { dod, content } = prepare(
      planText,
      taskTracking,
      decisionRecords.length ? formatPlanDecisions(decisionRecords, revision) : '',
    );
    if (content.length > limit)
      return yield* Effect.fail(
        planRefusal(
          'The saved plan, its decisions, and its Definition of Done are too large to review in full. Shorten them and request approval again.',
        ),
      );
    return {
      sessionId,
      path: planPath,
      revision,
      planText,
      content,
      dod,
      taskTracking,
      decisionCount: decisionRecords.length,
      ...(decisions === undefined ? {} : { decisions }),
    };
  });

  const checkReview = Effect.fnUntraced(function* (parameters: unknown) {
    if (!isRecord(parameters) || !isRecord(parameters.review) || parameters.review.sessionId !== host.context.sessionId)
      return yield* Effect.fail(planRefusal(PLAN_REVIEW_CHANGED));
    const review = yield* readReview().pipe(Effect.mapError(() => planRefusal(PLAN_REVIEW_CHANGED)));
    if (
      review.sessionId !== host.context.sessionId ||
      parameters.review.path !== review.path ||
      parameters.review.revision !== review.revision ||
      parameters.review.decisions !== review.decisions ||
      Boolean(parameters.review.taskTracking) !== review.taskTracking
    )
      return yield* Effect.fail(planRefusal(PLAN_REVIEW_CHANGED));
    return review;
  });

  // Only final application holds the Plan permit, never checkpointing or human approval.
  const requestPlan = Effect.fnUntraced(function* (
    enabled: boolean,
    nextFlavor: string,
    signal?: AbortSignal,
    approval?: {
      approvalId: string;
      sessionId: string;
      path: string;
      revision: string;
      decisions?: string;
      taskTracking?: boolean;
    },
  ) {
    const session = host.context.session;
    const coordinator = session.settingsSwitch;
    if (!coordinator || coordinator.isApplying()) {
      if (approval) throw new Error('Plan approval requires an independent settings switch.');
      return { warning: yield* selectPlan(enabled, nextFlavor) };
    }
    const source = [...(host.context.selection.state?.['mode'] ?? [])];
    const wasEnabled = selected();
    const previousFlavor = flavor;
    const version = noteVersion;
    const modes = source.filter((id) => id !== PLAN_MODE_ID);
    const planModes = (active: boolean, variant: string) =>
      active ? [...modes, PLAN_MODE_ID, 'plan:' + variant] : modes;
    const settings = Effect.fnUntraced(function* () {
      if (wasEnabled === enabled) return {};
      const config = enabled ? planningConfig()?.main : undefined;
      const saved = enabled
        ? undefined
        : ((yield* latestEntry(PLAN_MODEL_SNAPSHOT)) as PoHeadlessModelSettings | undefined);
      if (!saved && !config?.model && !config?.thinking) return {};
      if (!session.readModelSettings || !session.setModelSettings)
        throw new Error('This session cannot switch planning model settings.');
      const current = yield* planIo(() => session.readModelSettings!());
      const model = (value: PoHeadlessModelSettings) =>
        value.model ? [value.model.provider + '/' + value.model.id] : [];
      const target = saved ?? { ...current, ...(config ? yield* resolvePlanningSettings(current, config, false) : {}) };
      return {
        from: { model: model(current), thinking: [current.thinkingLevel] },
        to: { model: model(target), thinking: [target.thinkingLevel] },
      };
    });
    const initial = yield* settings();
    // The criteria verified with the approval, kept before Plan mode clears the plan document.
    let approvedCriteria: readonly string[] = [];
    const guard = Effect.fnUntraced(function* () {
      if (approval) approvedCriteria = (yield* checkReview({ review: approval })).dod.criteria;
      signal?.throwIfAborted();
      if (
        version !== noteVersion ||
        flavor !== previousFlavor ||
        JSON.stringify(host.context.selection.state?.['mode'] ?? []) !== JSON.stringify(source)
      )
        throw new Error(PLAN_REVIEW_CHANGED);
    });
    const validate = Effect.fnUntraced(function* () {
      if (enabled) yield* resolveFlavor(nextFlavor);
      if (JSON.stringify(yield* settings()) !== JSON.stringify(initial))
        throw new Error('Planning model settings changed.');
      yield* guard();
    });
    const admission = yield* planIo(() =>
      coordinator.request({
        from: { ...initial.from, mode: planModes(wasEnabled, previousFlavor) },
        to: { ...initial.to, mode: planModes(enabled, nextFlavor) },
        authority: approval ? 'plan:approval:' + approval.approvalId : 'plan:mode',
        ...(approval ? { approvedPlan: { path: approval.path, sha256: approval.revision } } : {}),
        signal,
        validate: () => run(validate()),
        apply: (_signal, target) =>
          run(
            transitions.withPermits(1)(
              Effect.gen(function* () {
                yield* validate();
                yield* selectPlan(enabled, nextFlavor, guard, target);
                if (!enabled) {
                  if (approval)
                    yield* planIo(() =>
                      session.appendCustomEntry(
                        'plan-review',
                        { decision: EXIT_PLAN_DECISION, ...approval },
                        planMetadata('approved', { path: approval.path }),
                      ),
                    );
                  // Re-entry must not revive a pending review from the previous planning session.
                  yield* planIo(() => session.appendCustomEntry(PLAN_DOCUMENT, null));
                  if (approval) yield* startPlanGoal(approval.path, approval.revision, approvedCriteria);
                }
              }).pipe(Effect.uninterruptible),
            ),
          ),
      }),
    );
    return { admission };
  });
  const restorePlanState = Effect.fnUntraced(function* () {
    const wanted = new Set([PLAN_FLAVOR_SNAPSHOT, ...(!selected() ? [PLAN_MODEL_SNAPSHOT] : [])]);
    const snapshots = new Map<string, unknown>();
    for (const type of wanted) snapshots.set(type, yield* latestEntry(type));
    const saved = snapshots.get(PLAN_FLAVOR_SNAPSHOT);
    if (saved !== undefined && saved !== null && typeof saved === 'object' && 'flavor' in saved) {
      const candidate = String((saved as { flavor: unknown }).flavor);
      // Retired flavors (`fable`, `code-review`, and `debug` unless a custom `debug` mode exists) are not
      // ids loadModes can find, so they plan as normal. Legacy `plan-debug-evidence` entries are ignored.
      flavor = candidate === 'fable' || candidate === 'code-review' ? 'normal' : candidate;
    }
    yield* loadModes().pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          modesError = error.message;
        }),
      ),
    );
    // Without custom modes on this host a saved custom id cannot come back.
    if (!options.planModes && !isBuiltIn(flavor)) flavor = 'normal';
    return snapshots;
  });
  modeOwner = defineMode({
    descriptor: {
      source: '@agimon-ai/po-plan',
      id: PLAN_MODE_ID,
      label: 'Plan',
      labelKey: 'mode.plan.plan',
      description: 'Read-only planning with built-in and custom flavors.',
      descriptionKey: 'mode.plan.readOnlyPlanningWithBuiltInAndCustomFlavors',
      order: 40,
      agentRequestable: true,
      activationSummary: 'Read-only planning: edits wait until you leave plan mode.',
      actions: [
        {
          id: 'activate',
          label: 'Activate',
          labelKey: 'mode.plan.activate',
          description: 'Activate plan mode or switch its planning flavor.',
          descriptionKey: 'mode.plan.activatePlanModeOrSwitchItsPlanningFlavor',
          contexts: ['headless'],
          parameters: [
            {
              name: 'flavor',
              label: 'Flavor',
              labelKey: 'mode.plan.flavor',
              // A string with closed suggestions: choices are fixed at registration, custom modes are not.
              kind: 'string',
              required: true,
              maxLength: 32,
            },
          ],
        },
        {
          id: 'deactivate',
          label: 'Deactivate',
          labelKey: 'mode.plan.deactivate',
          description: 'Exit plan mode and restore the previous agent configuration.',
          descriptionKey: 'mode.plan.exitPlanModeAndRestoreThePreviousAgentConfiguration',
          contexts: ['headless'],
          parameters: [],
        },
      ],
    },
    state: () => modeState(),
    handleAction(_runtime, actionId, argumentsValue, { signal }) {
      return run(
        transitions.withPermits(1)(
          Effect.gen(function* () {
            signal.throwIfAborted();
            if (actionId === 'activate') {
              const nextFlavor = yield* resolveFlavor(argumentsValue.flavor);
              const { admission } = yield* requestPlan(true, nextFlavor, signal);
              if (admission?.status === 'accepted')
                return { switchId: admission.id, message: 'Plan mode switch accepted: ' + admission.id };
              return {
                message: t('plan.mode.active', 'Plan mode is active with the {flavor} flavor.', {
                  flavor: flavorLabel(),
                }),
              };
            }
            if (actionId === 'deactivate') {
              const { warning, admission } = yield* requestPlan(false, flavor, signal);
              if (admission?.status === 'accepted')
                return { switchId: admission.id, message: 'Plan exit accepted: ' + admission.id };
              return {
                message: warning
                  ? t('plan.mode.deactivatedWarning', 'Plan mode deactivated. {warning}', { warning })
                  : t('plan.mode.deactivated', 'Plan mode deactivated.'),
              };
            }
            throw planRefusal(`Unknown plan mode action: ${actionId}`);
          }),
        ),
        signal,
      );
    },
  }).createOwner(undefined);
  const plugin: PlanServerSession = {
    contextSnapshot() {
      return { active: selected(), flavor, ...(lastPlanPath === undefined ? {} : { planPath: lastPlanPath }) };
    },
    mount(scope) {
      mounted = scope;
      const boundary = host.context.session.registerCheckpointBoundary?.((step) => {
        return run(
          notes.withPermits(1)(
            Effect.gen(function* () {
              if (step.signal?.aborted) return;
              const active = selected();
              if (active === lastNoteState && noteVersion === deliveredNote) return;
              const version = noteVersion;
              const id = yield* planIo(() =>
                step.appendMessage({
                  type: PLAN_STATE_NOTE,
                  text: planStateNote(active),
                  details: { active },
                  display: false,
                }),
              );
              if (id === undefined) return;
              deliveredNote = version;
              lastNoteState = active;
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning('po-plan: could not deliver Plan state note; the next checkpoint will retry.', {
                  cause,
                }),
              ),
            ),
          ),
        );
      });
      const stops: (() => void)[] = [
        () => boundary?.dispose(),
        scope.follow(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, (broker) => {
          const handle = broker.register({
            source: PLAN_PACKAGE,
            id: 'current-plan',
            label: 'Current plan',
            order: 100,
            snapshot: () => undefined,
            unstable_prompt: async () => {
              if (!selected()) return;
              const planPath = planDocumentPath(await run(latestEntry(PLAN_DOCUMENT)));
              return planPath ? `Current plan file: ${planPath}` : undefined;
            },
          });
          return () => handle.dispose();
        }),
        ...(modeOwner ? [serverPlanModes(host, modeOwner)(scope)] : []),
        serverPlanSubagentPolicy(host)(scope),
        ...(options.planModes ? [bindPlanAdmin(host, options.planModes, options.invocation)(scope)] : []),
        serverPlanNamespace(host, async (name, toolCallId, args, signal) => {
          const tool = plugin.tools.find((candidate) => candidate.name === name);
          if (!tool) throw new Error(`Plan tool is unavailable: ${name}`);
          return tool.execute(toolCallId, args, signal, undefined, codemodeToolContext(host.context));
        })(scope),
      ];
      const modes = options.planModes;
      if (modes) {
        const service = modes.service();
        const files = service.files(modes.runtime);
        stops.push(
          service.subscribe((change) => {
            if (change.file !== files.host && change.file !== files.workspace) return;
            // A failed reread is shown in the mode detail rather than lost.
            run(loadModes()).catch((error: unknown) => {
              modesError = error instanceof Error ? error.message : String(error);
              publishMode();
            });
          }),
        );
      }
      return async () => {
        if (mounted === scope) mounted = undefined;
        await runCleanups(stops.reverse(), 'Plan session cleanup failed.');
      };
    },
    resources: [
      {
        when: { state: { mode: PLAN_MODE_ID }, attribution: { kind: 'mode', name: PLAN_MODE_ID } },
        name: 'po-use-plan',
        description: 'Use Po Pi Plan to draft reviewable normal or custom plans, persist them, and exit safely.',
        kind: 'skill',
        path: packageResource.path(import.meta.url, 'src/prompts/po-use-plan/SKILL.md'),
        read: () => packageResource.read(import.meta.url, 'src/prompts/po-use-plan/SKILL.md'),
      },
    ],
    tools: [
      {
        when: { state: { mode: PLAN_MODE_ID }, attribution: { kind: 'mode', name: PLAN_MODE_ID } },
        name: WRITE_PLAN_TOOL,
        effect: 'session',
        label: 'Write Plan',
        mainAgentOnly: true,
        description: 'Save the supplied Markdown plan, or the plan already presented in the local session.',
        parameters: writePlanParameters,
        executionMode: 'serial',
        async execute(toolCallId, parameters, signal) {
          try {
            signal?.throwIfAborted();
            // Remote callers supply their own visible Markdown. Only local calls may use the journal.
            let content =
              typeof parameters === 'object' && parameters !== null && 'markdown' in parameters
                ? parameters.markdown
                : undefined;
            if (content !== undefined && typeof content !== 'string')
              throw new Error('Plan Markdown must be a string.');
            if (content === undefined) {
              for await (const entry of host.context.session.entriesNewestFirst({ type: 'message' })) {
                const message = entry.message as { role?: unknown; content?: unknown } | undefined;
                if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
                if (
                  !message.content.some((block: unknown) => {
                    if (!block || typeof block !== 'object') return false;
                    const call = block as { type?: unknown; id?: unknown; name?: unknown };
                    return (
                      call.type === 'toolCall' && call.id === toolCallId && PLAN_SAVE_CALLS.includes(String(call.name))
                    );
                  })
                )
                  continue;
                content = visiblePlanForToolCall([entry], toolCallId);
                break;
              }
            }
            if (content === undefined) {
              if (host.context.selection.state?.['mode']?.includes(PO_VOICE_AUTO_MODE_ID))
                throw new Error('Supply Markdown to write_plan during autonomous Voice; UI input is unavailable.');
              const requested = await host.context.client.request(
                {
                  kind: 'input',
                  title: 'Implementation plan',
                  multiline: true,
                },
                signal,
              );
              content = typeof requested === 'string' ? requested : '';
            }
            if (typeof content !== 'string' || !content.trim())
              throw new Error('No implementation plan content was supplied.');
            const markdown = content.trim();
            return await run(
              Effect.gen(function* () {
                const directory = yield* plansDirectory();
                const title = planTitleOf(markdown);
                const writtenAt = new Date().toISOString();
                const filename = `${planTitleSlug(markdown)}-${Date.now()}.md`;
                const filePath = yield* writeNewPlanFileEffect(
                  options.path,
                  directory,
                  filename,
                  `${markdown}\n`,
                  options.fileSystem,
                  options.guardedFiles ?? (options.invocation ? null : undefined),
                );
                return yield* transitions.withPermits(1)(
                  Effect.uninterruptible(
                    Effect.gen(function* () {
                      signal?.throwIfAborted();
                      yield* planIo(() =>
                        host.context.session.appendCustomEntry(
                          PLAN_DOCUMENT,
                          { path: filePath, content: markdown, title, writtenAt },
                          planMetadata('document', { path: filePath, title }),
                        ),
                      );
                      lastPlanPath = filePath;
                      yield* announcePlanDocument(filePath, title, writtenAt);
                      if (!selected()) yield* requestPlan(true, flavor, signal);
                      const dod = extractPlanDefinitionOfDone(markdown);
                      const saved = {
                        path: filePath,
                        written: true,
                        definitionOfDone: dod.criteria.length,
                        ...(dod.warnings.length ? { warnings: dod.warnings } : {}),
                      };
                      return { ...output(saved), structuredContent: saved };
                    }),
                  ),
                );
              }),
              signal,
            );
          } catch (error) {
            return output(error instanceof Error ? error.message : String(error), true);
          }
        },
      },
      {
        when: { state: { mode: PLAN_MODE_ID }, attribution: { kind: 'mode', name: PLAN_MODE_ID } },
        name: COMPLETE_PLAN_TOOL,
        effect: 'session',
        label: 'Complete Plan',
        mainAgentOnly: true,
        description: 'Request durable approval in Po to exit Plan mode and implement the exact saved revision.',
        // The optional review field is populated by the approval gate, not trusted from tool callers.
        parameters: { type: 'object', properties: { review: PLAN_REVIEW_PIN_SCHEMA }, additionalProperties: false },
        executionMode: 'serial',
        approval: {
          requirement: 'human',
          // The review can take hours: end the turn on the pending receipt and resume when the person decides.
          waitForDecision: true,
          async resolve() {
            const { sessionId, path, revision, decisions, taskTracking } = await run(readReview());
            return [
              {
                review: {
                  sessionId,
                  path,
                  revision,
                  ...(decisions === undefined ? {} : { decisions }),
                  ...(taskTracking ? { taskTracking: true } : {}),
                },
              },
            ];
          },
          async describe(parameters) {
            const review = await run(checkReview(parameters));
            return {
              source: 'Plan',
              title: 'Implement this saved plan?',
              summary:
                'Approve to compact the session, restore the previous model, exit read-only Plan mode in this session, and begin implementing this exact revision. Deny to keep planning.',
              details: [
                { label: 'Plan file', value: path.basename(review.path) },
                { label: 'Revision (SHA-256)', value: review.revision },
                ...(review.decisions === undefined
                  ? []
                  : [{ label: 'Pinned decisions', value: `${review.decisionCount} (${review.decisions})` }]),
                { label: 'Definition of Done', value: definitionOfDoneDetail(review.dod) },
              ],
              content: review.content,
            };
          },
        },
        async execute(_toolCallId, parameters, signal, _onUpdate, execution) {
          if (!execution.approvedCall) throw new Error('Implementation requires approval in Po. Nothing ran.');
          const approvalId = execution.approvedCall.approvalId;
          return run(
            Effect.gen(function* () {
              signal?.throwIfAborted();
              const { sessionId, path, revision, decisions, taskTracking } = yield* checkReview(parameters);
              const { admission } = yield* requestPlan(false, flavor, signal, {
                approvalId,
                sessionId,
                path,
                revision,
                ...(decisions === undefined ? {} : { decisions }),
                ...(taskTracking ? { taskTracking: true } : {}),
              });
              if (admission?.status !== 'accepted') throw planRefusal(PLAN_REVIEW_CHANGED);
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: `Plan exit accepted (${admission.id}). Stay read-only until the switch completes successfully. ${planExitText(taskTracking)} ${approvedRevisionText(path, revision)}`,
                  },
                ],
                details: {
                  status: admission.status,
                  id: admission.id,
                  path,
                  revision,
                  ...(decisions === undefined ? {} : { decisions }),
                },
              };
            }),
            signal,
          );
        },
      },
      {
        when: { state: { mode: PLAN_MODE_ID }, attribution: { kind: 'mode', name: PLAN_MODE_ID } },
        name: RECORD_PLAN_DECISION_TOOL,
        effect: 'session',
        label: 'Record Plan Decision',
        mainAgentOnly: true,
        description:
          'Record one structured decision for the saved plan. Pass supersedesId to replace an earlier decision; complete_plan pins every decision.',
        parameters: {
          type: 'object',
          properties: {
            topic: { type: 'string' },
            decision: { type: 'string' },
            rationale: { type: 'string' },
            alternatives: { type: 'array', items: { type: 'string' } },
            supersedesId: { type: 'string' },
          },
          required: ['topic', 'decision', 'rationale'],
          additionalProperties: false,
        },
        executionMode: 'serial',
        async execute(_toolCallId, parameters, signal) {
          try {
            const decision = await run(
              Effect.gen(function* () {
                const planPath = planDocumentPath(yield* latestEntry(PLAN_DOCUMENT));
                if (!planPath) return yield* Effect.fail(planRefusal('Save a plan before recording decisions.'));
                return yield* recordPlanDecisionEffect(
                  options.path,
                  planPath,
                  parameters,
                  'agent',
                  options.fileSystem,
                  options.guardedFiles ?? (options.invocation ? null : undefined),
                );
              }),
              signal,
            );
            return output(decision);
          } catch (error) {
            return output(error instanceof Error ? error.message : String(error), true);
          }
        },
      },
      {
        when: { state: { mode: PLAN_MODE_ID }, attribution: { kind: 'mode', name: PLAN_MODE_ID } },
        name: PLAN_DECISIONS_TOOL,
        effect: 'read',
        label: 'Plan Decisions',
        description: 'List the saved plan decisions, including person corrections and the ones still in force.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        executionMode: 'serial',
        async execute(_toolCallId, _parameters, signal) {
          try {
            const view = await run(
              Effect.gen(function* () {
                const planPath = planDocumentPath(yield* latestEntry(PLAN_DOCUMENT));
                if (!planPath) return yield* Effect.fail(planRefusal('Save a plan before reading decisions.'));
                return yield* planDecisionsViewEffect(
                  planPath,
                  options.fileSystem,
                  options.guardedFiles ?? (options.invocation ? null : undefined),
                );
              }),
              signal,
            );
            return output(view);
          } catch (error) {
            return output(error instanceof Error ? error.message : String(error), true);
          }
        },
      },
    ],
    hooks: [
      {
        when: { state: { mode: PLAN_MODE_ID }, attribution: { kind: 'mode', name: PLAN_MODE_ID } },
        event: 'before_agent_start',
        handle(event) {
          return run(
            Effect.gen(function* () {
              const prompt = typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
              const directory = yield* plansDirectory();
              // Served from memory; this is where a mode deleted since the last turn falls back.
              yield* loadModes().pipe(
                Effect.catch((error) =>
                  Effect.sync(() => {
                    modesError = error.message;
                  }),
                ),
              );
              const sections = [
                buildPlanModeBasePrompt(directory, PLAN_SERVER_CAPABILITIES),
                isBuiltIn(flavor) || !activeCustom
                  ? buildFlavorPlanningPrompt('normal')
                  : buildCustomPlanningPrompt(activeCustom),
                'If a current plan file is listed in context, read it before revising the plan or requesting approval so you use the latest edits.',
              ];
              return { systemPrompt: `${prompt}\n\n${sections.join('\n\n')}`.trim() };
            }),
          );
        },
      },
      {
        event: 'session_start',
        handle() {
          return run(
            Effect.gen(function* () {
              const snapshots = yield* restorePlanState();
              publishMode();
              // A plan written in an earlier session is still the session's plan, so
              // the dock has to hear about it again on every restart.
              const pointer = pointers ? yield* pointers.readEffect(host.context.sessionId) : undefined;
              if (pointer) {
                confirmedPlan = true;
                host.context.client.setStatus(
                  PLAN_STATUS_KEY,
                  formatPlanStatus(pointer.title, planStampOf(pointer.writtenAt)),
                );
              }
              // Restore a saved model override if Plan was not restored with the session.
              if (!selected()) yield* restoreModel(snapshots.get(PLAN_MODEL_SNAPSHOT));
            }),
          );
        },
      },
      {
        // Keep committed transitions in chronological order. Only legacy mode context is obsolete.
        event: 'context',
        async handle(event) {
          if (!Array.isArray(event.messages)) return;
          const active = selected();
          const messages = event.messages as {
            role?: string;
            timestamp?: number;
            customType?: string;
            details?: { active?: boolean };
          }[];
          const filtered = messages.filter((message) => message.customType !== PLAN_MODE_CONTEXT);
          const latest = filtered.findLastIndex((message) => message.customType === PLAN_STATE_NOTE);
          const keep = latest >= 0 && filtered[latest]?.details?.active === active && noteVersion === deliveredNote;
          // A checkpoint can defer the write across many tool calls. Moving this note past each
          // new result changes the previously accepted prefix and forces Claude to replay it.
          const prior = projectedNote;
          const continuation =
            prior &&
            prior.version === noteVersion &&
            prior.active === active &&
            filtered[prior.index - 1]?.timestamp === prior.anchor &&
            (filtered.length === prior.index || filtered[prior.index]?.role === 'assistant');
          // The checkpoint appends after the results. Project the durable copy at the
          // original position without changing stored history or splitting a tool batch.
          if (keep && continuation && latest > prior.index) {
            filtered.splice(prior.index, 0, ...filtered.splice(latest, 1));
            return { messages: filtered };
          }
          // A new turn can build context before the first tool checkpoint. Supply the current notice without waiting,
          // and mark it undelivered if compaction or history projection dropped the persisted note.
          if (!keep && (active || latest >= 0 || noteVersion !== deliveredNote)) {
            if (noteVersion === deliveredNote) noteVersion += 1;
            const reuse = continuation && prior.version === noteVersion && prior.index > latest;
            const index = reuse ? prior.index : filtered.length;
            const timestamp = reuse ? prior.timestamp : Date.now();
            const anchor = filtered[index - 1]?.timestamp;
            projectedNote =
              anchor === undefined ? undefined : { version: noteVersion, active, index, anchor, timestamp };
            return {
              messages: [
                ...filtered.slice(0, index),
                {
                  role: 'custom',
                  customType: PLAN_STATE_NOTE,
                  content: planStateNote(active),
                  display: false,
                  timestamp,
                },
                ...filtered.slice(index),
              ],
            };
          }
          projectedNote = undefined;
          return { messages: filtered };
        },
      },
      {
        event: 'operation_before',
        failure: 'block',
        async handle({ operation, args, argsLossy, effect: declaredEffect, outputs, caller }) {
          return await run(
            Effect.gen(function* () {
              if (!selected()) return;
              const rawTempDir = host.context.environment?.[PO_SESSION_TEMP_DIR];
              const tempDir =
                typeof rawTempDir === 'string' && path.isAbsolute(rawTempDir) && options.fileSystem !== undefined
                  ? rawTempDir
                  : undefined;
              const tempOptions = { path, cwd: host.context.cwd, tempDir: rawTempDir, fileSystem: options.fileSystem };
              if (
                operation.kind === 'tool'
                  ? operation.name === 'write' || operation.name === 'edit'
                  : operation.kind === 'codemode' &&
                    (operation.name === 'files.write' || operation.name === 'files.edit')
              ) {
                const input = args[0];
                if (
                  isRecord(input) &&
                  (yield* isAllowedTempPathEffect(input.path, { ...tempOptions, allowRoot: false }))
                )
                  return;
                return planOperationBlock(operation.name, tempDir);
              }
              // Image generation saves session artifacts without accepting a caller-selected output path.
              if (
                caller !== 'child' &&
                ((operation.kind === 'tool' && operation.name === 'imagegen') ||
                  (operation.kind === 'codemode' && operation.name === 'imagegen.generate'))
              )
                return;
              if (operation.kind === 'codemode' && operation.name === 'canvas.exportImage') {
                const input = args[0];
                if (
                  !argsLossy &&
                  isRecord(input) &&
                  Object.keys(input).every((key) => CANVAS_EXPORT_IMAGE_KEYS.has(key)) &&
                  typeof input.path === 'string' &&
                  input.path.length > 0 &&
                  !input.path.startsWith(OBSERVED_PLACEHOLDER_PREFIX)
                ) {
                  if (input.outputPath === undefined) return;
                  if (yield* isAllowedTemporaryCanvasPathEffect(input.outputPath, '.png', tempOptions)) return;
                }
                return planOperationBlock(operation.name, tempDir);
              }
              if (operation.kind === 'tool' && PLAN_CARRIER_TOOLS.has(operation.name)) return;
              // The main agent may run read-only diagnostics; subagents never get bash under PLAN_SUBAGENT_POLICY.
              if (
                caller !== 'child' &&
                (operation.kind === 'tool' ? operation.name === 'bash' : operation.name === 'shell.bash')
              )
                return;
              const effect =
                declaredEffect ??
                (operation.kind === 'tool' && PLAN_NATIVE_READ_TOOLS.has(operation.name) ? 'read' : undefined);
              if (effect === 'read' || effect === 'session') return;
              if (effect === undefined) {
                if (undeclaredEffectPolicy(host.context.environment) === 'enforce')
                  return planOperationBlock(operation.name, tempDir);
                return {
                  notes: [
                    `[note] Plan mode could not verify ${operation.name} as read-only because it declares no effect. It ran; treat it as read-only while planning.`,
                  ],
                };
              }
              if (!outputs?.length) return planOperationBlock(operation.name, tempDir);
              for (const output of outputs) {
                let value: unknown;
                if (typeof output.key === 'number') value = args[output.key];
                else {
                  const input = args[0];
                  if (!isRecord(input)) return planOperationBlock(operation.name, tempDir);
                  value = input[output.key];
                }
                if (value === undefined) {
                  if (output.optional === true) continue;
                  return planOperationBlock(operation.name, tempDir);
                }
                if (argsLossy || (typeof value === 'string' && value.startsWith(OBSERVED_PLACEHOLDER_PREFIX)))
                  return planOperationBlock(operation.name, tempDir);
                const allowed =
                  output.format === 'temporary-canvas'
                    ? yield* isAllowedTemporaryCanvasPathEffect(value, '.canvas.json', tempOptions)
                    : output.format === 'temporary-canvas-png'
                      ? yield* isAllowedTemporaryCanvasPathEffect(value, '.png', tempOptions)
                      : yield* isAllowedTempPathEffect(value, { ...tempOptions, allowRoot: output.allowRoot === true });
                if (!allowed) return planOperationBlock(operation.name, tempDir);
              }
              return;
            }),
          );
        },
      },
    ],
  };
  return plugin;
}

const DEFAULT_PLAN_TITLE = 'implementation-plan';
const PLAN_TITLE_MAX_LENGTH = 64;
export const PLAN_MODE_CONTEXT = 'agent-harness-plan-mode-context';
export const PLAN_EXIT_APPROVED_TEXT =
  'Implement only the approved revision after read-only Plan mode has been released.';
export const PLAN_EXIT_TASK_TRACKING_TEXT =
  'Track implementation progress with po-task: create one task per plan step (the `tasks` code-mode namespace, or the `task` tool without code mode), mark each in progress when you start it and done when it is verified.';

/** po-task registers the `task` tool and its code-mode guide; either one means the session can track tasks. */
function hasTaskTracking(host: PoHeadlessHostService): boolean {
  return host
    .inspectCapabilities()
    .capabilities.some(
      (capability) =>
        (capability.kind === 'tool' && capability.name === 'task') ||
        (capability.kind === 'skill' && capability.name === 'codemode-how-to-task'),
    );
}

/** The card's Definition of Done detail: the count, plus a truncation notice, within the 300-character value limit. */
function definitionOfDoneDetail(dod: PlanDefinitionOfDone): string {
  const kept = dod.truncated ? `, truncated: ${dod.criteria.length} of ${dod.totalFound} kept` : '';
  const value = dod.criteria.length
    ? `${dod.criteria.length} ${dod.criteria.length === 1 ? 'criterion' : 'criteria'}${kept}`
    : 'none';
  // safety-cap: approval dialog detail value bound
  return value.slice(0, PO_APPROVAL_TEXT_LIMITS.value);
}

export function planExitText(taskTracking: boolean): string {
  return taskTracking ? `${PLAN_EXIT_APPROVED_TEXT} ${PLAN_EXIT_TASK_TRACKING_TEXT}` : PLAN_EXIT_APPROVED_TEXT;
}

const GOAL_MODE_SOURCE = '@agimon-ai/po-goal';
const GOAL_MODE_ID = 'goal';
function approvedRevisionText(planPath: string, revision: string): string {
  return `Verify that ${planPath} has SHA-256 ${revision} before using it. If it changed, stop and request a fresh plan review.`;
}

export function planGoalObjective(planPath: string, revision: string): string {
  return `Implement the approved plan at ${planPath} end to end: complete every plan step and every tracked task, run the plan's verification, and fix failures until it passes. Stop only for a required approval or a blocker you cannot safely resolve. ${approvedRevisionText(planPath, revision)}`;
}

function planDocumentPath(document: unknown): string | undefined {
  return document !== null && typeof document === 'object' && 'path' in document && typeof document.path === 'string'
    ? document.path
    : undefined;
}
/** The plan's own heading, as the status line and the pointer record word it. */
export function planTitleOf(markdown: string): string {
  return markdown.match(/^#\s+(.+?)\s*$/m)?.[1] ?? DEFAULT_PLAN_TITLE;
}

export function planTitleSlug(markdown: string): string {
  const heading = planTitleOf(markdown);
  return (
    // safety-cap: plan title filename slug length bound
    heading
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, PLAN_TITLE_MAX_LENGTH) || DEFAULT_PLAN_TITLE
  );
}

export function visiblePlanForToolCall(entries: readonly unknown[], toolCallId: string): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as {
      type?: string;
      message?: { role?: string; content?: unknown };
    };
    if (candidate.type !== 'message' || candidate.message?.role !== 'assistant') continue;
    if (!Array.isArray(candidate.message.content)) continue;

    const toolIndex = candidate.message.content.findIndex((block) => {
      if (!block || typeof block !== 'object') return false;
      const content = block as { type?: string; id?: string; name?: string };
      return content.type === 'toolCall' && content.id === toolCallId && PLAN_SAVE_CALLS.includes(String(content.name));
    });
    if (toolIndex < 0) continue;

    const blocks = candidate.message.content;
    const plan = blocks
      .slice(0, toolIndex)
      .flatMap((block) => {
        if (!block || typeof block !== 'object') return [];
        const content = block as { type?: string; text?: unknown };
        return content.type === 'text' && typeof content.text === 'string' ? [content.text] : [];
      })
      .join('\n\n')
      .trim();
    return plan || undefined;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
