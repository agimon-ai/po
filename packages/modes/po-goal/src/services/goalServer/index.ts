import { PO_CONFIG_CONTRACT, PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import {
  awaitsCompletion,
  PO_BACKGROUND_WORK_CHANGED_EVENT,
  PO_BACKGROUND_WORK_CONTRACT,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';
import type {
  PoHeadlessActivity,
  PoHeadlessCommand,
  PoHeadlessHook,
  PoHeadlessHostService,
  PoHeadlessResource,
  PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PO_GOAL_WHEN } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { PO_REVIEW_ACTIVITY_CONTRACT, PO_REVIEW_CONTRACT, redactGoalEvidence } from '@agimon-ai/po-core/review';
import {
  EMPTY_PACKAGE_RESOURCE,
  type PoPackageResource,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { PoHostProcessService } from '@agimon-ai/po-core/sessionProtocol';
import { PO_SHELL_VARIABLES_CONTRACT, type PoShellEnvironmentBinding } from '@agimon-ai/po-core/shell';
import { defineMode, requestModeSwitch, type ModeOwner, type ModeState } from '@agimon-ai/po-mode';
import { Effect, Exit, Cause, Semaphore, type Path } from 'effect';

import { COMMAND_NAME, COMMAND_DESCRIPTION } from '../../constants/goal';
import {
  GOAL_ERROR_CODES,
  GoalError,
  GoalHistoryError,
  GoalReviewRejected,
  type GoalErrorCode,
} from '../../dataTypes/goalErrors';
import { checkpointGoalActiveTime, updateGoalUsage } from '../../models/accounting';
import { criteriaDigest, parseDefinitionOfDoneText } from '../../models/definitionOfDone';
import {
  classifyGoalRunFailure,
  nextToolFreeRepeatState,
  resetGoalSafetyEpoch,
  safetyLimitReached,
} from '../../models/safety';
import { decodeGoalStateEntries, GOAL_STATE_ENTRY_TYPE } from '../../models/stateCodec';
import {
  createGoal,
  formatStatus,
  goalSummary,
  incrementGoal,
  isResumableGoalStatus,
  transitionGoal,
} from '../../models/stateMachine';
import type { ActiveGoal, GoalCriterion, GoalCriterionEvidence } from '../../types/goal';
import {
  formatGoalCriteriaView,
  formatGoalStatusView,
  GOAL_CRITERIA_STATUS_KEY,
  GOAL_VIEW_STATUS_KEY,
} from '../../types/goalView';
import type { GoalHistoryPort } from '../../types/history';
import { bindDeclaredNamespace, bindGoalAdmin } from '../goalAdmin';
import {
  GOAL_CHECK_ENTRY,
  GOAL_CHECK_TIMEOUT_MS,
  parseCompletionEvidence,
  parseCriteriaEvidence,
  parseCriterionIds,
} from '../goalChecker';
import { goalError, goalIo, runGoal, type GoalInvocation } from '../goalEffects';
import { bindGoalInspectionNamespace, projectGoalInspection, type GoalInspectionSnapshot } from '../goalInspection';
import { GoalHistoryService } from '../history';
import { GoalHistoryStore } from '../historyStore';
import { parseGoalCommand, validateObjective } from '../parser';
import {
  buildContinuePrompt,
  buildGoalPrompt,
  buildGoalSystemPrompt,
  buildObjectiveUpdatedPrompt,
  buildResumePrompt,
  continueNotice,
  type GoalPromptContext,
} from '../prompts';
import { savedGoalEffects, type SavedGoal, type SavedGoalsStore } from '../savedGoals';
import { DEFAULT_GOAL_SETTINGS } from '../settings';
import { GOAL_PROMPTS, reviewGoal, type GoalClaim, type GoalReview } from './review';
import {
  buildGoalReviewerSnapshot,
  GOAL_ESCALATION_WHY,
  GOAL_REVIEWER_ESCALATE_AFTER,
  GOAL_REVIEWER_ID,
  GOAL_REVIEWER_LABEL,
  goalReviewFingerprint,
} from './reviewActivity';

const GOAL_CONTINUE_TYPE = 'goal-continue';

/** What the goal server reads from the scope it mounted in. */
export type GoalServerScope = Pick<PoServerScopeService, 'resolve' | 'on' | 'follow'>;

export interface GoalServer {
  readonly mode: ModeOwner;
  readonly tools: readonly PoHeadlessTool[];
  readonly commands: readonly PoHeadlessCommand[];
  readonly hooks: readonly PoHeadlessHook[];
  readonly resources: readonly PoHeadlessResource[];
  readonly activities?: readonly PoHeadlessActivity[];
  /** Binds locale, background work and goal admin to the scope; returns the detach. */
  readonly restoreOnReload: Effect.Effect<void, Error>;
  readonly inspect: () => GoalInspectionSnapshot;
  attach(scope: GoalServerScope): () => void;
  dispose(): Promise<void>;
}

/** What goal.complete, goal.block and goal.resume return: the review score and verdict, no status. */
function reviewResult(id: string, score: number | undefined, verdict: string, failedCriteria?: readonly string[]) {
  return {
    id,
    ...(score === undefined ? {} : { score }),
    verdict,
    ...(failedCriteria?.length ? { failedCriteria: [...failedCriteria] } : {}),
  };
}

/** The completion claim a closure approval shows the person. */
type ClosureClaim = { summary: string; evidence: string; criteria?: readonly GoalCriterionEvidence[] };

const invalidArgs = (message: string) => new GoalError({ code: 'member/invalid_args', message });

function parseDirectDecision(
  id: string,
  action: 'complete' | 'blocked' | 'active',
  input: unknown,
  criteria?: readonly GoalCriterion[],
  warn?: (message: string) => void,
): GoalClaim {
  const field = action === 'complete' ? 'summary' : action === 'blocked' ? 'reason' : 'evidence';
  const listField = action === 'complete' ? 'criteria' : action === 'blocked' ? 'blockedCriteria' : 'unblockedCriteria';
  if (
    typeof input !== 'object' ||
    !input ||
    Array.isArray(input) ||
    !('id' in input) ||
    input.id !== id ||
    !('evidence' in input)
  )
    throw invalidArgs('Provide the current goal.current() id and required evidence and claim.');
  const accepted = ['id', field, 'evidence', listField];
  const extra = Object.keys(input).filter((k) => !accepted.includes(k));
  // Extra fields cannot change the decision, so ignore them with a note instead of failing the call.
  if (extra.length) warn?.(`goal ignored unexpected field(s): ${extra.join(', ')}. Accepted: ${accepted.join(', ')}.`);
  const evidence = input.evidence;
  const listed = (input as Record<string, unknown>)[listField];
  if (action === 'active') {
    if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > 4000)
      throw invalidArgs('Describe fresh evidence that the blocker cleared (1 to 4000 characters).');
    const unblockedCriteria = parseCriterionIds(listed, listField, criteria);
    return { resume: true, evidence: evidence.trim(), ...(unblockedCriteria ? { unblockedCriteria } : {}) };
  }
  if (action === 'complete') {
    const claim = parseCompletionEvidence('summary' in input ? input.summary : undefined, evidence);
    const coverage = parseCriteriaEvidence(listed, criteria);
    return { ...claim, ...(coverage ? { criteria: coverage } : {}) };
  }
  const blockedCriteria = parseCriterionIds(listed, listField, criteria);
  const reason = 'reason' in input ? input.reason : undefined;
  if (
    typeof reason !== 'string' ||
    !reason.trim() ||
    reason.length > 1000 ||
    typeof evidence !== 'string' ||
    !evidence.trim() ||
    evidence.length > 4000
  )
    throw invalidArgs('Provide the needed external intervention (1 to 1000 characters) and evidence (1 to 4000).');
  return { reason: reason.trim(), evidence: evidence.trim(), ...(blockedCriteria ? { blockedCriteria } : {}) };
}

export function createGoalServer(
  host: PoHeadlessHostService,
  path: Path.Path,
  history?: GoalHistoryPort,
  savedGoals?: SavedGoalsStore,
  packageResource: PoPackageResource = EMPTY_PACKAGE_RESOURCE,
  invocation?: GoalInvocation,
  historyHost?: { readonly fileSystem: FileSystem; readonly hostProcess: PoHostProcessService },
): GoalServer {
  let scope: GoalServerScope | undefined;
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    (scope &&
      scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars)) ??
    formatMessage(fallback, vars);
  let goal: ActiveGoal | undefined;
  let modeOwner: ModeOwner | undefined;
  // ponytail: the picker keeps a session snapshot. Live changes from other sessions would need workspace change events.
  let savedGoalChoices: readonly SavedGoal[] = [];
  let revision = 0;
  let runEpoch = 0;
  let runGoalId: string | undefined;
  let activeRunId: unknown;
  let runMessages: unknown[] = [];
  let runToolAttempted = false;
  let runAutomatic = false;
  let pendingAutomatic = false;
  let readyForCheck = false;
  let compacting = false;
  let vetoedEpoch: number | undefined;
  let blockedTurn: number | undefined;
  let disposed = false;
  let shuttingDown = false;
  const closed = () => disposed || shuttingDown || host.context.session.closeReason === 'host_shutdown';
  // The host accepts automatic prompts only after startup admission and interrupted-run recovery.
  let sessionReady = false;
  let checker: AbortController | undefined;
  let checkRequested = false;
  // Goal ownership changes synchronously between yields (identity + revision
  // compare-and-swap). Serialize only publication to each ordered host sink.
  const journal = Semaphore.makeUnsafe(1);
  const selectionWrites = Semaphore.makeUnsafe(1);
  let settlingEpoch: number | undefined;
  let background: { service: PoBackgroundWorkService; generation: string } | undefined;
  type CheckLease = {
    lane: string | undefined;
    revision: number;
    goalId: string;
    background: typeof background;
    foreground?: () => boolean;
    denial?: string;
    denialCode?: GoalErrorCode;
    resume?: boolean;
  };

  const invoke = <T>(operation: () => Effect.Effect<T, Error>) => runGoal(Effect.suspend(operation), invocation);
  type NotificationInput =
    | string
    | {
        localization: {
          body: NonNullable<NonNullable<Parameters<typeof host.context.client.notify>[0]['localization']>['body']>;
        };
      };
  const notify = (message: NotificationInput, level: 'info' | 'warning' | 'error' = 'info') => {
    const body = typeof message === 'string' ? message : message.localization.body;
    return Promise.resolve(
      host.context.client.notify({
        body: typeof body === 'string' ? body : t(body.key, body.fallback, body.vars),
        level,
        ...(typeof message === 'string' ? {} : message),
      }),
    );
  };
  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
  /** Refusals about timing, not the claim. They block a completion without counting toward the pause. */
  const NO_STRIKE_CODES: ReadonlySet<GoalErrorCode> = new Set<GoalErrorCode>([
    'goal/pending_messages',
    'goal/background_pending',
    'goal/approval_pending',
  ]);
  // Review card updates are best effort: the goal keeps going and the close approval still reaches
  // the owner. Report a failure, but only once in a row, so a repeating one does not flood notices.
  let lastReviewWarning: string | undefined;
  const warnReviewSync = (action: string, error: unknown): void => {
    const message = 'Goal could not ' + action + ': ' + errorText(error);
    if (message === lastReviewWarning) return;
    lastReviewWarning = message;
    void notify(message, 'warning');
  };
  const invalidate = (): void => {
    revision += 1;
    checkRequested = false;
    checker?.abort();
  };
  const fence = (): void => {
    invalidate();
    runEpoch += 1;
    runGoalId = undefined;
    activeRunId = undefined;
    readyForCheck = false;
    pendingAutomatic = false;
  };
  const selected = () => (host.context.selection.state?.['mode'] ?? []).includes('goal');
  const modeState = (): ModeState => {
    const retained = selected() && goal !== undefined && goal.status !== 'complete';
    return {
      activation: selected() ? 'active' : 'inactive',
      condition:
        goal?.status === 'paused'
          ? 'paused'
          : goal?.status === 'blocked'
            ? 'blocked'
            : goal?.status === 'usage_limited' || goal?.status === 'budget_limited'
              ? 'limited'
              : 'ready',
      ...(retained ? { detail: goal?.status ?? 'active' } : {}),
      actions: [
        {
          id: 'start',
          enabled: !retained,
          ...(retained ? { disabledReason: 'A goal is already active.' } : {}),
          ...(!retained && savedGoalChoices.length > 0
            ? {
                suggestions: [
                  {
                    parameter: 'objective',
                    choices: savedGoalChoices.map(({ name, objective }) => ({ label: name, value: objective })),
                  },
                ],
              }
            : {}),
        },
        { id: 'end', enabled: retained, ...(retained ? {} : { disabledReason: 'No goal is active.' }) },
      ],
    };
  };
  const reviewListeners = new Set<() => void>();
  let reviewUpdatedAt = Date.now();
  let reviewsInFlight = 0;
  let checkClosureDecision: (() => Promise<void>) | undefined;

  const notifyReviewChanged = (): void => {
    reviewUpdatedAt = Date.now();
    for (const listener of reviewListeners) listener();
  };

  const openGoalEscalation = async (fingerprint: string, approvalId: string): Promise<void> => {
    const activity = scope?.resolve(PO_REVIEW_ACTIVITY_CONTRACT);
    if (!activity) return;
    try {
      await activity.openEscalation(GOAL_REVIEWER_ID, {
        fingerprints: [fingerprint],
        why: GOAL_ESCALATION_WHY,
        rounds: [1, 2],
        externalDecision: { kind: 'approval', id: approvalId },
      });
    } catch (error) {
      warnReviewSync('show its escalation on the Review card', error);
    }
  };

  const resolveGoalReview = async (): Promise<void> => {
    const activity = scope?.resolve(PO_REVIEW_ACTIVITY_CONTRACT);
    if (!activity) return;
    try {
      await activity.resolve(GOAL_REVIEWER_ID);
    } catch (error) {
      warnReviewSync('clear its Review card item', error);
    }
  };

  const publishMode = (): void => {
    modeOwner?.publish();
    host.context.client.setStatus(
      GOAL_VIEW_STATUS_KEY,
      goal ? formatGoalStatusView(goal.text, formatStatus(goal) ?? goal.status) : undefined,
    );
    host.context.client.setStatus(
      GOAL_CRITERIA_STATUS_KEY,
      goal?.criteria?.length
        ? formatGoalCriteriaView({
            criteria: goal.criteria.map(({ id, text }) => ({ id, text })),
            ...(goal.lastReview
              ? {
                  lastReview: {
                    action: goal.lastReview.action,
                    accepted: goal.lastReview.accepted,
                    ...(goal.lastReview.score === undefined ? {} : { score: goal.lastReview.score }),
                    verdict: goal.lastReview.verdict,
                    ...(goal.lastReview.failedCriteria?.length
                      ? { failedCriteria: [...goal.lastReview.failedCriteria] }
                      : {}),
                  },
                }
              : {}),
          })
        : undefined,
    );
    notifyReviewChanged();
  };
  const persist = (resumeReferences?: readonly string[]) => {
    const snapshot = goal ? { ...goal } : null;
    const session = host.context.session;
    const lane = session.conversationId;
    return journal.withPermit(
      Effect.uninterruptible(
        goalIo(() => {
          if (lane !== session.conversationId) throw new Error('Goal journal lane changed before append.');
          return session.appendCustomEntry('goal-state', {
            goal: snapshot,
            ...(resumeReferences ? { resumeReferences } : {}),
          });
        }),
      ),
    );
  };
  const send = (message: NotificationInput, level?: 'error' | 'warning' | 'info') =>
    goalIo(() => notify(message, level));
  const selectMode = Effect.fnUntraced(
    function* (enabled: boolean) {
      if (closed() || Boolean(goal) !== enabled) return;
      const modes = (host.context.selection.state?.['mode'] ?? []).filter((mode) => mode !== 'goal');
      yield* goalIo(() =>
        host.changeSelection({ axis: 'state', key: 'mode', values: enabled ? [...modes, 'goal'] : modes }),
      );
      if (!closed()) publishMode();
    },
    (selection) => selectionWrites.withPermit(selection),
  );
  const requireGoal = (): ActiveGoal => {
    if (!goal) throw new Error('There is no active goal.');
    return goal;
  };
  const tokenTotal = Effect.fnUntraced(function* () {
    const snapshot = yield* goalIo(async () => host.context.session.tokenSnapshot?.([GOAL_CHECK_ENTRY]));
    return snapshot?.available &&
      typeof snapshot.totalTokens === 'number' &&
      Number.isSafeInteger(snapshot.totalTokens) &&
      snapshot.totalTokens >= 0
      ? snapshot.totalTokens
      : undefined;
  });
  const updateUsage = Effect.fnUntraced(function* (current: ActiveGoal, valid: () => boolean = () => true) {
    const total = yield* tokenTotal();
    if (closed() || current !== goal || !valid()) return false;
    if (total !== undefined) updateGoalUsage(current, Math.max(total, current.baselineTokens + current.tokensUsed));
    else {
      // Unknown coverage must never erase the durable last-known measurement.
      checkpointGoalActiveTime(current, Date.now(), current.status === 'active');
      if (current.tokenBudget !== undefined) {
        // Retaining invalidates the idle lease. Finish journaling the pause even when that cancels the read.
        yield* Effect.uninterruptible(
          retain('paused', {
            localization: {
              body: {
                key: 'goal.notification.usageUnavailable',
                fallback: 'Goal token usage is unavailable. Resume when complete usage coverage is available.',
              },
            },
          }),
        );
        return false;
      }
    }
    return true;
  });
  const archive = Effect.fnUntraced(function* (
    current: ActiveGoal,
    reason: string,
    summary?: string,
    valid: () => boolean = () => true,
    commit: () => void = () => {},
    verify: Effect.Effect<boolean> = Effect.succeed(true),
  ) {
    if (!history && !historyHost)
      return yield* Effect.fail(
        new GoalHistoryError({ message: 'Goal history requires host filesystem and process services.' }),
      );
    history ??= new GoalHistoryService(
      yield* goalIo(() =>
        GoalHistoryStore.create(host.context.cwd, {
          path,
          fileSystem: historyHost!.fileSystem,
          hostProcess: historyHost!.hostProcess,
          poRoot: host.context.environment?.PO_ROOT,
          invocation,
          homeDirectory: host.context.configHomeDirectory,
          environment: host.context.environment,
        }),
      ),
      invocation,
    );
    const store = history instanceof GoalHistoryService ? history : new GoalHistoryService(history, invocation);
    const currentArchive = () => !closed() && goal === current && valid();
    return yield* store.archiveIfCurrent(
      {
        id: current.id,
        objective: current.text,
        status: reason === 'complete' ? 'complete' : current.status,
        reason: summary ?? reason,
        ...(current.tokenBudget === undefined ? {} : { budget: current.tokenBudget }),
        archivedAt: new Date().toISOString(),
        startedAt: new Date(current.startedAt).toISOString(),
        ...(reason === 'complete' ? { completedAt: new Date().toISOString() } : {}),
        ...(current.criteria?.length ? { criteria: current.criteria } : {}),
        ...(current.lastReview?.score === undefined ? {} : { lastScore: current.lastReview.score }),
      },
      currentArchive,
      verify,
      commit,
    );
  });
  const admit = Effect.fnUntraced(function* (text: string, explicit = false) {
    if (closed()) throw new Error('Goal session is closing.');
    if (!host.context.session.admitPrompt) throw new Error('The host cannot admit a Goal turn.');
    // Explicit user actions may steer a running agent. An automatic continuation must start an idle run.
    yield* goalIo(() => host.context.session.admitPrompt!(text, explicit ? 'steer' : 'prompt'));
  });
  // The person did not write a continuation, so the transcript shows its notice instead of a message from them.
  const admitContinuation = Effect.fnUntraced(function* (current: GoalPromptContext) {
    const session = host.context.session;
    const text = buildContinuePrompt(current);
    if (!session.admitMessage) return yield* admit(text);
    if (closed()) throw new Error('Goal session is closing.');
    yield* goalIo(() =>
      session.admitMessage!(
        { type: GOAL_CONTINUE_TYPE, text, display: true, details: { notice: continueNotice(current) } },
        'followUp',
      ),
    );
  });
  const retain = Effect.fnUntraced(function* (
    status: 'paused' | 'blocked' | 'usage_limited' | 'budget_limited',
    reason: NotificationInput,
    inTurn = false,
  ) {
    if (inTurn) {
      invalidate();
      runGoalId = undefined;
      blockedTurn = runEpoch;
    } else fence();
    const retained = transitionGoal(requireGoal(), status);
    goal = retained;
    yield* persist();
    if (closed() || goal !== retained) return;
    publishMode();
    yield* send(reason, 'warning');
  });
  const blockGoal = Effect.fnUntraced(function* (blocker: NonNullable<ActiveGoal['blocker']>) {
    goal = { ...requireGoal(), blocker };
    yield* retain(
      'blocked',
      {
        localization: {
          body: {
            key: 'goal.notification.blocked',
            fallback: 'Goal blocked: {reason}',
            vars: { reason: blocker.reason },
          },
        },
      },
      true,
    );
    yield* Effect.promise(() => resolveGoalReview());
  });
  const matchesLease = (lease: CheckLease) =>
    !closed() &&
    (lease.foreground ? lease.foreground() : readyForCheck) &&
    lease.lane === host.context.session.conversationId &&
    selected() &&
    revision === lease.revision &&
    goal?.id === lease.goalId &&
    (lease.resume ? goal.status === 'blocked' : goal.status === 'active') &&
    background !== undefined &&
    background === lease.background &&
    background.service.generation === background.generation;
  const backgroundIdle = (lease: CheckLease) => {
    if (!matchesLease(lease)) return false;
    const snapshot = lease.background!.service.snapshot(host.context.sessionId);
    // A service (dev server, watcher) never finishes, so it must not hold the goal back.
    const pending = snapshot.items.find(awaitsCompletion);
    if (pending) lease.denial = `Waiting for background work from ${pending.provider}.`;
    else if (snapshot.errors.length)
      lease.denial = `Cannot verify background work from ${snapshot.errors[0]!.provider}.`;
    if (lease.denial) lease.denialCode = 'goal/background_pending';
    return matchesLease(lease) && !pending && snapshot.errors.length === 0;
  };
  const currentLease = Effect.fnUntraced(function* (lease: CheckLease) {
    const matches = () => matchesLease(lease);
    if (!matches()) return false;
    return yield* Effect.gen(function* () {
      const activity = yield* goalIo(() => host.context.session.activity());
      if (activity.hasPendingMessages) {
        lease.denial = 'Process pending session messages before submitting a claim.';
        lease.denialCode = 'goal/pending_messages';
        return false;
      }
      if (!matches() || (!lease.foreground && !activity.isIdle)) return false;
      // A yielded approval resumes the session with its outcome; continuing now would act before the person decides.
      if (yield* goalIo(async () => scope?.resolve(PO_APPROVAL_CONTRACT)?.blocksAutomaticResume?.())) {
        lease.denial = 'Wait for the pending approval outcome.';
        lease.denialCode = 'goal/approval_pending';
        return false;
      }
      return backgroundIdle(lease);
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));
  });

  const finishGoal = Effect.fnUntraced(function* (
    lease: CheckLease,
    decision: { summary: string; evidence: string },
    policyCurrent: () => boolean,
  ) {
    const completed = requireGoal();
    if (
      !(yield* archive(
        completed,
        'complete',
        `${decision.summary}\n\nEvidence: ${decision.evidence}`,
        () => policyCurrent() && backgroundIdle(lease),
        () => {
          fence();
          goal = undefined;
        },
        // Approval and host activity can change without a revision event.
        // Bound the final check inside writer exclusion and fail closed.
        currentLease(lease).pipe(
          Effect.interruptible,
          Effect.timeout(1000),
          Effect.orElseSucceed(() => false),
        ),
      ))
    )
      return false;
    if (closed() || goal) return true;
    yield* persist();
    if (closed() || goal) return true;
    yield* Effect.promise(() => resolveGoalReview());
    yield* selectMode(false);
    yield* send(
      {
        localization: {
          body: {
            key: 'goal.notification.complete',
            fallback: 'Goal complete: {goal}',
            vars: { goal: completed.text },
          },
        },
      },
      'info',
    );
    return true;
  });

  // Both Node and edge attach the admitted session scope. Never read config from disk here.
  const reviewPolicy = () => {
    const config = scope?.resolve(PO_CONFIG_CONTRACT);
    const feature =
      scope?.resolve(PO_REVIEW_CONFIG_CONTRACT)?.resolveFeature('goal', { defaultEnabled: false }) ??
      config?.getSnapshot().settings.review?.features?.goal;
    return { generation: config?.generation, enabled: feature?.enabled ?? false, model: feature?.models?.[0] };
  };
  const decideGoal = Effect.fnUntraced(function* (
    lease: CheckLease,
    decision: GoalClaim,
    reviewed: { review?: GoalReview } = {},
  ) {
    const eligible = currentLease(lease).pipe(
      Effect.timeout(1000),
      Effect.orElseSucceed(() => false),
    );
    if (!(yield* eligible) || !matchesLease(lease)) return false;
    const current = requireGoal();
    if (
      'resume' in decision &&
      (!current.blocker || safetyLimitReached(current, DEFAULT_GOAL_SETTINGS.continuationLimits))
    )
      return false;
    const reviewer = scope?.resolve(PO_REVIEW_CONTRACT);
    const policy = reviewPolicy();
    const policyCurrent = () => {
      const latest = reviewPolicy();
      return (
        scope?.resolve(PO_REVIEW_CONTRACT) === reviewer &&
        latest.generation === policy.generation &&
        latest.enabled === policy.enabled &&
        latest.model === policy.model
      );
    };
    const valid = () => matchesLease(lease) && goal === current && policyCurrent();
    const withinLimits = Effect.gen(function* () {
      const total = yield* tokenTotal();
      if (!valid() || (current.tokenBudget !== undefined && total === undefined)) return false;
      if (total !== undefined) updateGoalUsage(current, Math.max(total, current.baselineTokens + current.tokensUsed));
      return current.tokenBudget === undefined || current.tokensUsed < current.tokenBudget;
    });
    if (!(yield* withinLimits)) return false;
    if (reviewer && reviewer.sessionId !== host.context.sessionId) return false;
    const verdict = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        reviewsInFlight += 1;
        notifyReviewChanged();
      }),
      () => reviewGoal(reviewer, current, decision, policy, () => scope?.resolve(PO_MODEL_PROMPTS_CONTRACT)),
      () =>
        Effect.sync(() => {
          reviewsInFlight = Math.max(0, reviewsInFlight - 1);
          notifyReviewChanged();
        }),
    );
    reviewed.review = verdict;
    if (!valid()) return false;
    // Record only a review that ran: a score, a rejection or an outage. Review off records nothing.
    if (verdict.score !== undefined || !verdict.ok) {
      current.lastReview = {
        action: 'summary' in decision ? 'complete' : 'reason' in decision ? 'block' : 'resume',
        accepted: verdict.ok,
        ...(verdict.score === undefined ? {} : { score: verdict.score }),
        // safety-cap: persisted review verdict storage bound
        verdict: verdict.verdict.slice(0, 1500),
        ...(!verdict.ok && verdict.failedCriteria?.length ? { failedCriteria: verdict.failedCriteria } : {}),
        at: Date.now(),
      };
    }
    if (!verdict.ok) {
      // Never let settlement or a background-work event retry a vetoed decision.
      vetoedEpoch = runEpoch;
      yield* persist();
      // The Activity checklist shows the reviewer's score and unmet criteria right away.
      publishMode();
      // A scored rejection returns its score and verdict. An outage has no score and fails.
      return yield* Effect.fail(
        verdict.score === undefined
          ? new GoalError({ code: 'goal/review_unavailable', message: verdict.verdict })
          : new GoalReviewRejected({
              score: verdict.score,
              verdict: verdict.verdict,
              failedCriteria: verdict.failedCriteria,
            }),
      );
    }
    if (!(yield* withinLimits) || !(yield* eligible) || !valid()) return false;
    if ('summary' in decision) {
      const epoch = runEpoch;
      // The first idle failure explains a closure that did not happen. It reaches
      // the agent in the next continuation instead of only failing the switch.
      let deferredFailure: string | undefined;
      const refuse = (reason: string): never => {
        deferredFailure ??= reason;
        throw new Error(reason);
      };
      delete current.completionDeferredFailure;
      const admission = switchGoal(
        false,
        () =>
          Effect.gen(function* () {
            // Rebuild the idle lease after compaction and any publication wait.
            const idle: CheckLease = { ...lease, foreground: undefined, revision };
            if (!(yield* Effect.uninterruptible(finishGoal(idle, decision, policyCurrent))))
              refuse(idle.denial ?? 'Goal eligibility changed before closure.');
          }),
        () => {
          const idle: CheckLease = { ...lease, revision, foreground: () => sessionReady };
          if (epoch !== runEpoch) refuse('The session restarted before closure.');
          if (current.status !== 'active') refuse('The goal is no longer active.');
          if (!policyCurrent()) refuse('Goal review policy changed after review.');
          if (!backgroundIdle(idle)) refuse(idle.denial ?? 'Goal eligibility changed before closure.');
        },
      );
      if (admission) {
        const admitted = yield* goalIo(() => admission);
        reportDeferredFailure(
          current,
          decision,
          verdict.score !== undefined,
          epoch,
          admitted.settled,
          () => deferredFailure,
        );
        return admitted.id;
      }
      return yield* Effect.uninterruptible(finishGoal(lease, decision, policyCurrent));
    }
    if ('reason' in decision) {
      yield* Effect.uninterruptible(
        blockGoal({ reason: decision.reason, evidence: decision.evidence, references: verdict.references }),
      );
      return true;
    }
    // This foreground turn owns the resumed goal. Do not admit another prompt
    // or reset the safety epoch as a person can with /goal resume.
    invalidate();
    const resumed = transitionGoal(current, 'active');
    goal = resumed;
    runGoalId = resumed.id;
    vetoedEpoch = undefined;
    const saved = yield* Effect.exit(Effect.uninterruptible(persist(verdict.references)));
    if (Exit.isFailure(saved)) {
      if (goal === resumed) {
        goal = current;
        runGoalId = undefined;
      }
      return yield* Effect.failCause(saved.cause);
    }
    if (closed() || goal !== resumed) return false;
    publishMode();
    return true;
  });

  // A reviewed completion closes later, at idle, through a settings switch. If the goal is
  // still this objective once that switch settles, record why and ask the owner to close it.
  // Retrying would loop: each closure attempt can fail the same way at idle.
  const reportDeferredFailure = (
    reviewed: ActiveGoal,
    decision: { summary: string; evidence: string },
    reviewRan: boolean,
    epoch: number,
    settled: Promise<{ reason?: string }> | undefined,
    observed: () => string | undefined,
  ) => {
    if (!settled) return;
    void settled
      .then(
        (status) => status.reason,
        (error: unknown) => errorText(error),
      )
      .then(async (reason) => {
        const failure = observed() ?? reason ?? 'The settings switch that closes the goal did not finish.';
        const recorded = await runGoal(
          Effect.gen(function* () {
            if (closed() || epoch !== runEpoch || goal !== reviewed || reviewed.status !== 'active') return false;
            // safety-cap: persisted deferred failure storage bound
            reviewed.completionDeferredFailure = redactGoalEvidence(failure).slice(0, 1000);
            yield* persist();
            return true;
          }),
          invocation,
        );
        if (!recorded || closed() || goal !== reviewed) return;
        const check = reviewRan ? 'Goal review accepted it' : 'Goal review is turned off, so no second check ran';
        await requestClosure(reviewed, decision, new Error('Closure failed at idle: ' + failure), undefined, {
          summary:
            'The agent says this goal is done. ' +
            check +
            '. The goal could not close automatically: ' +
            // safety-cap: approval summary failure excerpt bound
            redactGoalEvidence(failure).slice(0, 300) +
            '\n\nApprove: clear this goal. It is not marked complete.\nReject: keep it paused. Use /goal resume to continue.',
          reviewRan,
        });
      })
      .catch((error: unknown) => notify(errorText(error), 'error'));
  };
  // Editing preserves the history ID. Issue a handle for this exact objective
  // instance so a completion prepared before an edit cannot close its successor.
  const handles = new WeakMap<ActiveGoal, string>();
  const completing = new WeakSet<ActiveGoal>();
  const failedCompletion = async (
    id: string,
    current: ActiveGoal,
    decision: ClosureClaim,
    failure: unknown,
    callId?: string,
    binding?: PoShellEnvironmentBinding,
  ) => {
    if (!current.completionFailedOnce) {
      current.completionFailedOnce = true;
      await invoke(() => persist());
      notifyReviewChanged();
      const retry = ' Do not repeat this claim. Only retry once after resolving the cause.';
      if (failure instanceof GoalReviewRejected)
        return reviewResult(id, failure.score, failure.verdict + retry, failure.failedCriteria);
      if (failure instanceof GoalError)
        throw new GoalError({ code: failure.code, message: failure.message + retry, cause: failure });
      throw new Error(errorText(failure) + retry, { cause: failure });
    }
    const approvalId = await requestClosure(
      current,
      decision,
      failure,
      callId,
      {
        summary:
          'The agent tried to complete this goal twice and both attempts failed.\n\nApprove: clear this goal. It is not marked complete.\nReject: keep it paused. Use /goal resume to continue.',
        reviewRan: failure instanceof GoalReviewRejected || undefined,
        unavailable:
          'Goal paused after two failed completions. Approval unavailable. Do not retry. Use /goal clear or /goal resume.',
      },
      binding,
    );
    const failedCriteria =
      failure instanceof GoalReviewRejected ? failure.failedCriteria : current.lastReview?.failedCriteria;
    const fp = goalReviewFingerprint(current.id, failedCriteria);
    await openGoalEscalation(fp, approvalId);
    notifyReviewChanged();
    return {
      ...reviewResult(
        id,
        failure instanceof GoalReviewRejected ? failure.score : undefined,
        'Goal paused after two failed completions. Do not retry. Wait for the owner to decide. Last failure: ' +
          // safety-cap: paused-goal failure detail bound
          errorText(failure).slice(0, 2000),
        failure instanceof GoalReviewRejected ? failure.failedCriteria : undefined,
      ),
      approvalId,
    };
  };
  // Read the active environment selection so a closure request can be replayed after approval.
  // A failed read leaves the request unbound; the replay then fails closed, as before.
  const readEnvironmentBinding = async (): Promise<PoShellEnvironmentBinding | undefined> => {
    const provider = scope?.resolve(PO_SHELL_VARIABLES_CONTRACT);
    const read = provider?.binding
      ? () => provider.binding!()
      : provider?.snapshot
        ? () => provider.snapshot!().pipe(Effect.map(({ profileId, generation }) => ({ profileId, generation })))
        : undefined;
    if (!read) return undefined;
    return invoke(read).catch((error: unknown) => {
      void notify('Goal could not read the environment for its close request: ' + errorText(error), 'warning');
      return undefined;
    });
  };
  // Pause the goal and ask the owner to close it. Shared by repeated failed completions and
  // reviewed completions that could not close at idle, so neither loops back to the agent.
  const requestClosure = async (
    current: ActiveGoal,
    decision: ClosureClaim,
    failure: unknown,
    callId: string | undefined,
    copy: { summary: string; unavailable?: string; reviewRan?: boolean },
    binding?: PoShellEnvironmentBinding,
  ) => {
    // Fence before any await. A rejected or lost receipt must never restart autonomous work.
    fence();
    const request = crypto.randomUUID();
    const paused = transitionGoal(current, 'paused');
    paused.closeRequest = request;
    goal = paused;
    publishMode();
    await invoke(() => persist());
    if (closed() || goal !== paused)
      throw new GoalError({ code: 'goal/run_ended', message: 'Goal changed before close approval.' });
    const approval = scope?.resolve(PO_APPROVAL_CONTRACT);
    if (!approval?.submit)
      throw new GoalError({
        code: 'goal/approval_unavailable',
        message: copy.unavailable ?? 'Goal paused. Approval unavailable. Use /goal clear or /goal resume.',
      });
    const score = failure instanceof GoalReviewRejected ? failure.score : current.lastReview?.score;
    const failing = failure instanceof GoalReviewRejected ? (failure.failedCriteria ?? []) : [];
    const criteria = current.criteria ?? [];
    const proof = new Map((decision.criteria ?? []).map((item) => [item.id, item]));
    const checklist = criteria.map((criterion) => {
      const item = proof.get(criterion.id);
      const mark = failing.includes(criterion.id) ? '[unmet]' : item ? '[' + item.status + ']' : '[no evidence]';
      return criterion.id + ' ' + mark + ' ' + criterion.text + (item ? '\n  Evidence: ' + item.evidence : '');
    });
    // safety-cap: approval detail value bound
    const bounded = (value: string) => (value.length > 300 ? value.slice(0, 299) + '\u2026' : value);
    const details = [
      ...(score === undefined ? [] : [{ label: 'Review score', value: score + '/10' }]),
      { label: 'Definition of Done', value: criteria.length ? criteria.length + ' criteria' : 'none' },
      ...(failing.length ? [{ label: 'Unmet criteria', value: bounded(failing.join(', ')) }] : []),
    ];
    const content = [
      'You are approving: clear this goal. It will not be marked complete.',
      ...(copy.reviewRan === undefined
        ? []
        : ['Goal review: ' + (copy.reviewRan ? 'on' : 'off. No second check ran.')]),
      'Objective: ' + current.text,
      'Definition of Done:' + (checklist.length ? '\n' + checklist.join('\n') : ' none'),
      'Proposed result: ' + decision.summary,
      'Evidence: ' + decision.evidence,
      // safety-cap: approval content failure detail bound
      'Last failure: ' + errorText(failure).slice(0, 2000),
    ]
      .map(redactGoalEvidence)
      .join('\n\n');
    // Bind the request to the environment it was made in, the same way code mode binds its own
    // approvals. Without a binding the approved replay fails closed even when nothing changed.
    const environmentBinding = binding ?? (await readEnvironmentBinding());
    const receipt = await approval.submit({
      sessionId: host.context.sessionId,
      toolCallId: callId ?? request,
      operation: { kind: 'codemode', name: 'goal.closePaused' },
      requirement: 'human',
      conflictKey: 'goal.closePaused:' + request,
      description: {
        source: 'Goal',
        ownerOnly: true,
        title: 'Clear this goal?',
        summary: copy.summary,
        details: details.map((item) => ({ ...item, value: redactGoalEvidence(item.value) })),
        content,
      },
      argumentFormat: 'positional',
      ...(environmentBinding ? { environmentBinding } : {}),
      input: [
        {
          request,
          id: current.id,
          objective: current.text,
          criteriaDigest: criteriaDigest(current.criteria),
          lane: host.context.session.conversationId,
        },
      ],
    });
    if (closed() || goal !== paused)
      throw new GoalError({ code: 'goal/run_ended', message: 'Goal changed during close approval.' });
    paused.pendingClosureApprovalId = receipt.id;
    await invoke(() => persist());
    return receipt.id;
  };
  const bindGoal = (bound: GoalServerScope) =>
    bindDeclaredNamespace(bound, host, PO_GOAL_WHEN, (available) => ({
      name: 'goal',
      access: { caller: 'main', effect: 'session' },
      summary:
        'Goal mode: inspect the current objective, complete verified work, record an external blocker or resume after resolution. Main agent only. Evidence is required; built-in review is opt-in and mandatory policy still applies.',
      portable: true,
      errorCodes: GOAL_ERROR_CODES,
      approval: {
        closePaused: {
          requirement: 'human',
          ownerOnly: true,
          // closePaused re-checks the request, goal, objective, criteria and lane itself,
          // so an environment change while the owner decides must not cancel the close.
          environmentIndependent: true,
          describe() {
            throw new Error('Only Goal may request closure after two failed completions.');
          },
        },
      },
      declarations: `/** One person-set Definition of Done criterion. The agent cannot change it. */
interface GoalCriterion { id: string; text: string }
interface CurrentGoal { id: string; objective: string; criteria?: GoalCriterion[]; status?: 'blocked'; blocker?: { reason:string; evidence:string; references?:string[] } }
/** Proof for one criterion: what observed result shows it met, or why it does not apply (1 to 1000 characters). */
interface CriterionEvidence { id: string; status: 'met' | 'not_applicable'; evidence: string }
/** The review of a goal decision. A score above 8 (0 to 10) with no failedCriteria is accepted; the verdict explains it and names missing proof. failedCriteria lists criterion IDs the reviewer found unmet. No score means review is off. approvalId means the goal paused for the owner after two failed completions. */
interface GoalReview { id: string; score?: number; verdict: string; failedCriteria?: string[]; approvalId?: string }
/** Failures carry error.code: 'member/invalid_args' (fix the input; no strike), 'goal/already_completing', 'goal/pending_messages', 'goal/background_pending' or 'goal/approval_pending' (wait, then retry; no strike), 'goal/not_eligible', 'goal/review_unavailable', 'goal/approval_unavailable' or 'goal/run_ended' (read goal.current() in a new exec). */
declare const goal: {
  /** Read the active or blocked objective, its Definition of Done and its opaque decision ID, or null. Describe observed results in evidence. Execution IDs are optional hints. */
  current(): Promise<CurrentGoal | null>;
  /** Resume in this turn only after a fresh execution proves the external blocker cleared. unblockedCriteria names the criteria it frees. */
  resume(input: { id: string; evidence: string; unblockedCriteria?: string[] }): Promise<GoalReview>;
  /** Complete only the verified current objective with summary and evidence (1 to 4000 characters each). When the goal has criteria, criteria must cover every c1..cn exactly once or the call fails with member/invalid_args before any review. */
  complete(input: { id: string; summary: string; evidence: string; criteria?: CriterionEvidence[] }): Promise<GoalReview>;
  /** Retain a goal requiring external intervention. Include the needed action (1 to 1000 characters) and evidence (1 to 4000). blockedCriteria names the unmet criteria it blocks. */
  block(input: { id: string; reason: string; evidence: string; blockedCriteria?: string[] }): Promise<GoalReview>;
};`,
      bind(run) {
        if (run.sessionId !== host.context.sessionId) throw new Error('goal belongs to another session.');
        let retired = false;
        run.onDispose(() => {
          retired = true;
        });
        const original = goal;
        const epoch = runEpoch;
        const lane = host.context.session.conversationId;
        const live = () =>
          !closed() &&
          !retired &&
          !run.signal.aborted &&
          available() &&
          goal === original &&
          epoch === runEpoch &&
          // The host creates a fresh session facade on each context read.
          run.sessionId === host.context.sessionId &&
          lane === host.context.session.conversationId;
        const read = () => {
          run.signal.throwIfAborted();
          if (run.caller !== 'main' || run.background)
            throw new GoalError({
              code: 'goal/not_eligible',
              message: 'Use goal from the main agent in a foreground exec.',
            });
          host.assertActive('@agimon-ai/po-goal');
          if (!live())
            throw new GoalError({
              code: 'goal/run_ended',
              message: 'Goal changed or this run ended. Read goal.current() in a new exec.',
            });
          if (!original || (original.status !== 'active' && original.status !== 'blocked')) return null;
          const id = handles.get(original) ?? crypto.randomUUID();
          handles.set(original, id);
          return {
            id,
            objective: original.text,
            ...(original.criteria?.length ? { criteria: structuredClone([...original.criteria]) } : {}),
            ...(original.status === 'blocked'
              ? { status: original.status, blocker: structuredClone(original.blocker) }
              : {}),
          };
        };
        const decide = async (action: 'complete' | 'blocked' | 'active', input: unknown) => {
          const started = Date.now();
          const name = action === 'complete' ? 'complete' : action === 'blocked' ? 'block' : 'resume';
          // The goal tool card draws the call from the same args and result.
          const record = (ok: boolean, outcome: unknown) => {
            const text = outcome instanceof Error ? outcome.message : JSON.stringify(outcome);
            const result = outcome instanceof Error ? undefined : (outcome as ReturnType<typeof reviewResult>);
            run.record?.({
              name: 'goal.' + name,
              tool: 'goal',
              args: { action: name, ...(original?.criteria?.length ? { criteria: original.criteria.length } : {}) },
              ok,
              ms: Date.now() - started,
              ...(ok ? {} : { error: text }),
              result: {
                content: [{ type: 'text', text }],
                details: {
                  action: name,
                  ok,
                  ...(result?.score === undefined ? {} : { score: result.score }),
                  ...(result?.failedCriteria ? { failedCriteria: result.failedCriteria } : {}),
                  ...(outcome instanceof GoalError ? { code: outcome.code } : {}),
                },
              },
            });
          };
          try {
            const outcome = await decideOnce(action, input);
            record(!('ok' in outcome) || outcome.ok !== false, outcome);
            return outcome;
          } catch (failure) {
            record(false, failure instanceof Error ? failure : new Error(String(failure)));
            throw failure;
          }
        };
        const decideOnce = async (action: 'complete' | 'blocked' | 'active', input: unknown) => {
          const current = read();
          if (!current || !original) throw new GoalError({ code: 'goal/not_eligible', message: 'No active goal.' });
          const decision = parseDirectDecision(current.id, action, input, original.criteria, (message) =>
            run.note?.(message),
          );
          const resume = 'resume' in decision;
          const lease: CheckLease = {
            resume,
            goalId: original.id,
            revision,
            background,
            lane,
            // The working turn is executing this call, so it need not itself
            // be idle. Every other eligibility condition applies.
            foreground: () =>
              live() &&
              sessionReady &&
              (resume ? blockedTurn === epoch : runGoalId === original.id) &&
              !readyForCheck &&
              settlingEpoch !== epoch &&
              original.status === (resume ? 'blocked' : 'active') &&
              (original.tokenBudget === undefined || original.tokensUsed < original.tokenBudget),
          };
          const completion = 'summary' in decision && original.status === 'active';
          if (completion && completing.has(original))
            throw new GoalError({
              code: 'goal/already_completing',
              message: 'Completion already in progress. Do not retry.',
            });
          const release = run.holdForeground?.();
          if (completion) completing.add(original);
          const reviewed: { review?: GoalReview } = {};
          try {
            const accepted = await runGoal(decideGoal(lease, decision, reviewed), invocation, run.signal);
            if (!accepted)
              throw new GoalError({
                code: lease.denialCode ?? 'goal/not_eligible',
                message:
                  lease.denial ??
                  'Goal eligibility changed. Check the current turn, objective, budget and session readiness.',
              });
            const verdict = reviewed.review?.verdict ?? 'Accepted.';
            return reviewResult(
              current.id,
              reviewed.review?.score,
              typeof accepted === 'string'
                ? verdict +
                    ' The goal closes once this turn ends and the session is idle with no background work. If it cannot close, the next goal continuation states why.'
                : verdict,
            );
          } catch (failure) {
            if (!completion || !live() || revision !== lease.revision || runGoalId !== original.id) {
              if (failure instanceof GoalReviewRejected)
                return reviewResult(current.id, failure.score, failure.verdict, failure.failedCriteria);
              throw failure;
            }
            // Waiting messages, background work or a pending approval say nothing about the claim.
            // Refuse it, but do not spend one of the two attempts that lead to a pause.
            if (failure instanceof GoalError && NO_STRIKE_CODES.has(failure.code)) throw failure;
            return await failedCompletion(
              current.id,
              original,
              decision,
              failure,
              run.toolCallId,
              run.environmentBinding,
            );
          } finally {
            if (completion) completing.delete(original);
            release?.();
          }
        };
        return Object.assign(Object.create(null), {
          closePaused: async (input: unknown) => {
            if (
              !run.approvedCall ||
              run.caller !== 'main' ||
              !live() ||
              original?.status !== 'paused' ||
              !original.closeRequest ||
              !input ||
              typeof input !== 'object' ||
              !('request' in input) ||
              input.request !== original.closeRequest ||
              !('id' in input) ||
              input.id !== original.id ||
              !('objective' in input) ||
              input.objective !== original.text ||
              // A changed Definition of Done invalidates the approval that showed the old one.
              ('criteriaDigest' in input ? input.criteriaDigest : undefined) !== criteriaDigest(original.criteria) ||
              ('lane' in input ? input.lane : undefined) !== lane
            )
              throw new GoalError({
                code: 'goal/not_eligible',
                message: 'Goal closure is not approved or the objective changed.',
              });
            host.assertActive('@agimon-ai/po-goal');
            const cleared = await invoke(end);
            if (!cleared) throw new GoalError({ code: 'goal/run_ended', message: 'Goal changed before closure.' });
            return cleared === true ? { status: 'cleared' } : cleared;
          },
          current: async () => read(),
          resume: (input: unknown) => decide('active', input),
          complete: (input: unknown) => decide('complete', input),
          block: (input: unknown) => decide('blocked', input),
        });
      },
    }));

  const check = (lease: CheckLease, controller: AbortController) => {
    const signal = controller.signal;
    const prepare = Effect.gen(function* () {
      if (!(yield* currentLease(lease)) || !goal || !matchesLease(lease)) return;
      const currentGoal = goal;
      if (!(yield* updateUsage(currentGoal, () => matchesLease(lease)))) return;
      if (!(yield* currentLease(lease)) || !matchesLease(lease)) return;
      return currentGoal;
    }).pipe(Effect.timeout(GOAL_CHECK_TIMEOUT_MS));
    const commit = (currentGoal: ActiveGoal | undefined) =>
      Effect.gen(function* () {
        if (!currentGoal || signal.aborted || !matchesLease(lease)) return;
        if (currentGoal.tokenBudget !== undefined && currentGoal.tokensUsed >= currentGoal.tokenBudget) {
          yield* retain('budget_limited', {
            localization: {
              body: {
                key: 'goal.notification.budgetReached',
                fallback: 'Goal token budget reached. The unfinished goal has been retained.',
              },
            },
          });
          return;
        }
        const cause = safetyLimitReached(currentGoal, DEFAULT_GOAL_SETTINGS.continuationLimits);
        if (cause) {
          goal = { ...currentGoal, safetyPauseCause: cause };
          yield* retain('paused', {
            localization: {
              body: {
                key: 'goal.notification.safetyPaused',
                fallback: 'Goal paused by safety limit: {cause}. Run /goal resume to continue.',
                vars: { cause },
              },
            },
          });
          return;
        }
        // Reserve before calling the non-idempotent host. A restart must not replay
        // an admission whose outcome was lost. Only a new settlement re-arms it.
        currentGoal.idleConsumed = true;
        yield* persist();
        const eligible = yield* Effect.raceFirst(currentLease(lease), invalidated).pipe(
          Effect.timeout(GOAL_CHECK_TIMEOUT_MS),
        );
        if (!eligible || !matchesLease(lease)) {
          // No admission was attempted. Leave the turn recoverable if work arrived during the write.
          if (
            !closed() &&
            goal === currentGoal &&
            readyForCheck &&
            lease.lane === host.context.session.conversationId
          ) {
            currentGoal.idleConsumed = false;
            yield* persist();
          }
          return;
        }
        // Consume readiness before admission so duplicate events cannot send a second prompt.
        fence();
        pendingAutomatic = true;
        const continuing = incrementGoal(currentGoal);
        // The continuation below reports a deferred closure failure once.
        delete continuing.completionDeferredFailure;
        const attempt = yield* Effect.exit(
          Effect.gen(function* () {
            yield* admitContinuation(currentGoal);
            if (closed() || goal !== currentGoal) return;
            goal = continuing;
            yield* persist();
            if (!closed() && goal === continuing) publishMode();
          }),
        );
        if (Exit.isFailure(attempt) && !closed() && (goal === currentGoal || goal === continuing)) {
          const error = Cause.squash(attempt.cause);
          goal = currentGoal;
          yield* retain('paused', {
            localization: {
              body: {
                key: 'goal.notification.continuationFailed',
                fallback: 'Goal continuation failed: {error}',
                vars: { error: errorText(error) },
              },
            },
          });
        }
      });
    const invalidated = Effect.callback<undefined>((resume) => {
      const stop = () => resume(Effect.undefined);
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
      return Effect.sync(() => signal.removeEventListener('abort', stop));
    });
    const program = Effect.raceFirst(prepare, invalidated).pipe(
      Effect.flatMap(commit),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const error = Cause.squash(cause);
          if (!signal.aborted && matchesLease(lease))
            yield* retain('paused', {
              localization: {
                body: {
                  key: 'goal.notification.checkRetry',
                  fallback: 'Goal check failed: {error} Run /goal resume to retry.',
                  vars: { error: errorText(error) },
                },
              },
            });
          else if (!Cause.hasInterruptsOnly(cause)) yield* send(errorText(error), 'error');
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (checker !== controller) return;
          checker = undefined;
          if (checkRequested) scheduleCheck();
        }),
      ),
    );
    void runGoal(program, invocation).catch((error: unknown) => {
      if (!signal.aborted)
        return notify(
          {
            localization: {
              body: {
                key: 'goal.notification.checkFailed',
                fallback: 'Goal check could not start: {error}',
                vars: { error: errorText(error) },
              },
            },
          },
          'error',
        );
      return undefined;
    });
  };
  // Reservation is synchronous. Activity/approval reads, journal
  // appends and history publication never block unrelated state changes.
  const scheduleCheck = () => {
    const pending = host.context.session.settingsSwitch?.current();
    if (
      pending?.to.mode &&
      !pending.to.mode.includes('goal') &&
      ['waiting', 'compacting', 'applying'].includes(pending.phase)
    )
      return;
    if (checker) {
      checkRequested = checker.signal.aborted;
      return;
    }
    checkRequested = false;
    if (
      !sessionReady ||
      host.context.session.admissionReady === false ||
      compacting ||
      goal?.status !== 'active' ||
      vetoedEpoch === runEpoch
    )
      return;
    const lease: CheckLease = { goalId: goal.id, revision, background, lane: host.context.session.conversationId };
    if (!matchesLease(lease)) return;
    checker = new AbortController();
    check(lease, checker);
  };

  const bindBackgroundWork = (bound: GoalServerScope): (() => void) => {
    const stopFollow = bound.follow(PO_BACKGROUND_WORK_CONTRACT, (service) => {
      const binding = { service, generation: service.generation };
      background = binding;
      invalidate();
      scheduleCheck();
      const unsubscribe = bound.on(PO_BACKGROUND_WORK_CHANGED_EVENT, () => {
        if (background !== binding) return;
        invalidate();
        scheduleCheck();
      });
      return () => {
        unsubscribe();
        if (background === binding) {
          background = undefined;
          invalidate();
        }
      };
    });
    const stopSelection = host.subscribeSelection(() => {
      invalidate();
      scheduleCheck();
    });
    return () => {
      stopSelection();
      stopFollow();
    };
  };

  const switchGoal = (enabled: boolean, apply: () => Effect.Effect<unknown, Error>, validate?: () => void) => {
    const previous = goal;
    const check = () => {
      host.assertActive('@agimon-ai/po-goal');
      if (closed() || goal !== previous) throw new Error('Goal changed during switch.');
      validate?.();
    };
    return requestModeSwitch(
      host,
      'goal',
      enabled,
      async (signal) => {
        let entered = false;
        // Wait outside the plugin lease. Never replay a mutation or undo another writer's change.
        const program = Effect.suspend(() => {
          signal?.throwIfAborted();
          check();
          entered = true;
          return apply();
        });
        try {
          await runGoal(program, invocation, signal, 'accepted-switch');
        } catch (error) {
          if (entered && !closed() && goal !== previous) {
            fence();
            goal = previous;
            await runGoal(persist(), invocation);
            publishMode();
          }
          throw goalError(error);
        }
      },
      check,
      enabled ? 'goal:start' : 'goal:reviewed-completion',
    );
  };
  const start = Effect.fnUntraced(function* (
    objective: string,
    budget: number | undefined,
    criteria?: readonly GoalCriterion[],
  ) {
    const error = validateObjective(objective);
    if (error) throw new Error(error);
    // Confirmation may be outstanding for minutes. Only commit if it still
    // describes the current goal, and never hold the state permit while asking.
    const expected = goal;
    const expectedRevision = revision;
    if (expected && expected.status !== 'complete') {
      const accepted = yield* goalIo(() =>
        host.context.client.request({
          kind: 'confirm',
          title: t('goal.confirm.replace', 'Replace goal?'),
          message: t('goal.confirm.replaceMessage', 'Current goal: {current}\n\nNew goal: {next}', {
            current: expected.text,
            next: objective,
          }),
        }),
      );
      if (accepted !== true) return false;
    }
    const current = () => !closed() && goal === expected && revision === expectedRevision;
    if (!current()) return false;
    const baselineTokens = yield* tokenTotal();
    if (budget !== undefined && baselineTokens === undefined)
      throw new Error('Goal token usage is unavailable; a token-budgeted goal cannot start.');
    if (!current()) return false;
    const commit = Effect.gen(function* () {
      const started = createGoal(objective.trim(), budget, { baselineTokens, ...(criteria ? { criteria } : {}) });
      const replace = () => {
        fence();
        goal = started;
        runGoalId = goal.id;
      };
      if (expected && expected.status !== 'complete') {
        if (!(yield* archive(expected, 'replaced', undefined, current, replace))) return false;
      } else replace();
      if (closed() || goal !== started) return false;
      yield* persist();
      if (closed() || goal !== started) return false;
      yield* Effect.promise(() => resolveGoalReview());
      yield* selectMode(true);
      if (closed() || goal !== started || !selected()) return false;
      const kickoff = yield* Effect.exit(admit(buildGoalPrompt(started), true));
      if (closed() || goal !== started) return false;
      if (Exit.isFailure(kickoff)) {
        const error = Cause.squash(kickoff.cause);
        yield* retain('paused', {
          localization: {
            body: {
              key: 'goal.notification.kickoffFailed',
              fallback: 'Goal kickoff failed: {error}',
              vars: { error: errorText(error) },
            },
          },
        });
        return false;
      }
      return true;
    });
    const admission = switchGoal(true, () => commit);
    if (admission) return { switchId: (yield* goalIo(() => admission)).id };
    return yield* commit;
  });
  const requestRunAbort = (): void => {
    // Cancellation may wait for the command that requested it to finish.
    void host.context.session.abort().catch((error: unknown) =>
      notify(
        {
          localization: {
            body: {
              key: 'goal.notification.stopFailed',
              fallback: 'Goal could not stop the current run: {error}',
              vars: { error: errorText(error) },
            },
          },
        },
        'error',
      ),
    );
  };
  const endNow = Effect.fnUntraced(function* () {
    const current = goal;
    const expectedRevision = revision;
    const clear = () => {
      fence();
      goal = undefined;
    };
    if (current) {
      if (!(yield* archive(current, 'cleared', undefined, () => expectedRevision === revision, clear))) return false;
    } else clear();
    if (closed() || goal) return false;
    yield* persist();
    if (closed() || goal) return false;
    // Show the cleared goal and stop the run before deselecting the mode. A settings
    // switch waits for idle, so stopping first keeps the person's removal prompt.
    publishMode();
    yield* Effect.promise(() => resolveGoalReview());
    if (current) requestRunAbort();
    yield* selectMode(false);
    return true;
  });
  // A person removing a goal is never held for review or an idle settings switch.
  // Review gates only the agent's own completion.
  const end = endNow;
  const readSnapshot = Effect.fnUntraced(function* (epoch: number) {
    const snapshot = yield* goalIo(async () => host.context.session.customSnapshot?.(GOAL_STATE_ENTRY_TYPE));
    if (closed() || epoch !== runEpoch) return;
    if (snapshot?.available && snapshot.entry) {
      return decodeGoalStateEntries([snapshot.entry]).goal;
    }
    return undefined;
  });
  const startSession = Effect.fnUntraced(function* () {
    fence();
    compacting = false;
    goal = undefined;
    const epoch = runEpoch;
    const restored = yield* readSnapshot(epoch);
    if (closed() || epoch !== runEpoch) return;
    goal = restored;
    void checkClosureDecision?.();
    if (goal?.status === 'complete') {
      if (
        !(yield* archive(goal, 'complete', 'Restored completed goal.', () => epoch === runEpoch)) ||
        epoch !== runEpoch
      )
        return;
      goal = undefined;
      yield* persist();
    }
    if (goal) {
      if (goal.status === 'active') goal.activeStartedAt = Date.now();
      yield* selectMode(true);
      if (closed() || epoch !== runEpoch || !goal) return;
      readyForCheck = goal.status === 'active' && !goal.idleConsumed;
    } else publishMode();
    scheduleCheck();
  });
  const settled = (event: Readonly<Record<string, unknown>>): void => {
    const epoch = runEpoch;
    if (event.runId === undefined || activeRunId === event.runId) blockedTurn = undefined;
    const messages = [...runMessages];
    const toolAttempted = runToolAttempted;
    const automatic = runAutomatic;
    void runGoal(
      Effect.gen(function* () {
        if (
          closed() ||
          settlingEpoch === epoch ||
          epoch !== runEpoch ||
          !goal ||
          goal.id !== runGoalId ||
          readyForCheck ||
          (activeRunId !== undefined && event.runId !== undefined && activeRunId !== event.runId)
        )
          return;
        settlingEpoch = epoch;
        if (!(yield* updateUsage(goal, () => epoch === runEpoch))) return;
        if (epoch !== runEpoch || !goal || goal.id !== runGoalId) return;
        const failure = classifyGoalRunFailure(messages, event.status, event.error);
        if (failure) {
          yield* retain(failure === 'aborted' ? 'paused' : failure, {
            localization: {
              body: {
                key: 'goal.notification.stopped',
                fallback: 'Goal stopped: {failure}. Run /goal resume to continue.',
                vars: { failure },
              },
            },
          });
          return;
        }
        goal.idleConsumed = vetoedEpoch === epoch;
        if (automatic) {
          goal.automaticModelTurns += 1;
          Object.assign(goal, nextToolFreeRepeatState(goal, messages, toolAttempted));
        }
        if (goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget)
          goal = transitionGoal(goal, 'budget_limited');
        yield* persist();
        if (epoch !== runEpoch) return;
        readyForCheck = true;
        publishMode();
        return true;
      }).pipe(
        Effect.tap((ready) =>
          Effect.sync(() => {
            if (ready) scheduleCheck();
          }),
        ),
      ),
      invocation,
    ).catch((error: unknown) =>
      notify(
        {
          localization: {
            body: {
              key: 'goal.notification.settlementFailed',
              fallback: 'Goal settlement failed: {error}',
              vars: { error: errorText(error) },
            },
          },
        },
        'error',
      ),
    );
  };
  const dispose = async (): Promise<void> => {
    disposed = true;
    await runCleanups(
      [
        fence,
        () => host.context.client.setStatus(GOAL_VIEW_STATUS_KEY, undefined),
        () => host.context.client.setStatus(GOAL_CRITERIA_STATUS_KEY, undefined),
      ],
      'Goal cleanup failed.',
    );
  };

  modeOwner = defineMode<undefined>({
    descriptor: {
      source: '@agimon-ai/po-goal',
      id: 'goal',
      label: 'Goal',
      labelKey: 'mode.goal.goal',
      description: 'Persistent objective execution with optional token budgeting.',
      descriptionKey: 'mode.goal.persistentObjectiveExecutionWithOptionalTokenBudgeting',
      order: 100,
      agentRequestable: true,
      activationSummary: 'The agent keeps working on the objective until it is done or you end it.',
      actions: [
        {
          id: 'start',
          label: 'Start',
          labelKey: 'mode.goal.start',
          description: 'Start a persistent goal.',
          descriptionKey: 'mode.goal.startAPersistentGoal',
          contexts: ['headless'],
          parameters: [
            {
              name: 'objective',
              label: 'Objective',
              labelKey: 'mode.goal.objective',
              kind: 'string',
              required: true,
              minLength: 1,
            },
            {
              name: 'budget',
              label: 'Token budget',
              labelKey: 'mode.goal.tokenBudget',
              kind: 'number',
              required: false,
              integer: true,
              minimum: 1,
            },
            {
              name: 'definitionOfDone',
              label: 'Definition of Done',
              labelKey: 'mode.goal.definitionOfDone',
              kind: 'string',
              required: false,
            },
          ],
        },
        {
          id: 'end',
          transition: 'deactivate',
          label: 'End',
          labelKey: 'mode.goal.end',
          description: 'End the current goal.',
          descriptionKey: 'mode.goal.endTheCurrentGoal',
          contexts: ['headless'],
          parameters: [],
        },
      ],
    },
    state: modeState,
    async handleAction(_runtime, actionId, argumentsValue, execution) {
      execution.signal.throwIfAborted();
      if (!host.context.session.settingsSwitch) invalidate();
      if (actionId === 'start') {
        const started = await runGoal(
          start(
            String(argumentsValue.objective ?? ''),
            typeof argumentsValue.budget === 'number' ? argumentsValue.budget : undefined,
            parseDefinitionOfDoneText(
              typeof argumentsValue.definitionOfDone === 'string' ? argumentsValue.definitionOfDone : undefined,
            ),
          ),
          invocation,
          execution.signal,
        );
        if (typeof started === 'object') return started;
        return {
          message: started ? t('goal.mode.started', 'Goal started.') : t('goal.mode.unchanged', 'Goal unchanged.'),
        };
      }
      if (actionId === 'end') {
        const ended = await invoke(end);
        if (typeof ended === 'object') return ended;
        return { message: t('goal.mode.ended', 'Goal ended.') };
      }
      throw new Error(`Unknown goal mode action: ${actionId}`);
    },
  }).createOwner(undefined);

  return {
    mode: modeOwner!,
    // Replacement packages miss session_start and session_ready. Recover the
    // selected objective without changing selection or admitting a new prompt.
    restoreOnReload: Effect.gen(function* () {
      if (!host.context.session.started) return;
      const epoch = runEpoch;
      const restored = selected() ? yield* readSnapshot(epoch) : undefined;
      if (closed() || epoch !== runEpoch) return;
      sessionReady = true;
      if (!restored || restored.status === 'complete') return;
      goal = restored;
      if (goal.status === 'active') runGoalId = goal.id;
      if (goal.status === 'blocked') blockedTurn = epoch;
    }),
    inspect() {
      return projectGoalInspection({
        goal,
        pendingCheck: readyForCheck,
        completionInProgress: goal !== undefined && completing.has(goal),
      });
    },
    attach(bound) {
      scope = bound;
      // A restored goal waits for both the startup hook and actual host admission.
      const admission = host.context.session.onAdmissionReady?.(() => {
        if (!closed() && scope === bound) scheduleCheck();
      });
      const stops = [
        ...(admission ? [admission] : []),
        bindBackgroundWork(bound),
        // Goal review prompts for prompts.list/read; each review composes its rule prose at build time.
        bound.follow(PO_MODEL_PROMPTS_CONTRACT, (prompts) => prompts.register(GOAL_PROMPTS)),
        bound.follow(PO_REVIEW_ACTIVITY_CONTRACT, (activity) => {
          const registration = activity.register({
            id: GOAL_REVIEWER_ID,
            label: GOAL_REVIEWER_LABEL,
            escalateAfter: GOAL_REVIEWER_ESCALATE_AFTER,
            snapshot: () =>
              buildGoalReviewerSnapshot({
                goal,
                reviewEnabled: reviewPolicy().enabled,
                checking: reviewsInFlight > 0,
                escalationOpen: Boolean(goal?.pendingClosureApprovalId),
                updatedAt: reviewUpdatedAt,
              }),
            subscribe: (listener) => {
              reviewListeners.add(listener);
              return () => {
                reviewListeners.delete(listener);
              };
            },
          });
          return () => {
            registration.dispose();
          };
        }),
        bound.follow(PO_APPROVAL_CONTRACT, (approval) => {
          if (!approval.onChanged || !approval.decisionStatus) return;
          const checkDecision = async () => {
            const approvalId = goal?.pendingClosureApprovalId;
            if (!approvalId) return;
            try {
              const status = await approval.decisionStatus?.(approvalId);
              if (!status || status.state === 'pending' || status.state === 'running') return;
              if (goal?.pendingClosureApprovalId !== approvalId || closed()) return;
              delete goal.pendingClosureApprovalId;
              await invoke(() => persist());
              await resolveGoalReview();
              notifyReviewChanged();
            } catch (error) {
              warnReviewSync('check the close approval for the Review card', error);
            }
          };
          checkClosureDecision = checkDecision;
          void checkDecision();
          const unsubscribe = approval.onChanged(() => {
            void checkDecision();
          });
          return () => {
            if (checkClosureDecision === checkDecision) checkClosureDecision = undefined;
            unsubscribe();
          };
        }),
        bindGoal(bound),
        bindGoalInspectionNamespace(bound, {
          sessionId: host.context.sessionId,
          isLive: () => !closed() && scope === bound,
          inspect: () =>
            projectGoalInspection({
              goal,
              pendingCheck: readyForCheck,
              completionInProgress: goal !== undefined && completing.has(goal),
            }),
        }),
        ...(savedGoals
          ? [
              bindGoalAdmin(
                bound,
                host,
                savedGoals,
                (goals) => {
                  savedGoalChoices = goals;
                  modeOwner?.publish();
                },
                invocation,
              ),
            ]
          : []),
      ];
      return () => {
        for (const stop of stops.reverse()) stop();
        if (scope === bound) scope = undefined;
      };
    },
    resources: [
      {
        when: { state: { mode: 'goal' }, attribution: { kind: 'mode', name: 'goal' } },
        name: 'codemode-how-to-goal',
        description:
          'Describe execution results for goal.complete and goal.block. Use goal.resume after an external blocker clears. Reconcile pending work and reuse existing evidence.',
        pinned: true,
        kind: 'skill',
        // Declared so the skill's links are known while Goal mode is off and its text is not read.
        relations: [
          { kind: 'references', skill: 'codemode-how-to-task', evidence: 'declared' },
          { kind: 'references', skill: 'codemode-how-to-plan', evidence: 'declared' },
        ],
        path: packageResource.path(import.meta.url, 'src/prompts/codemode-how-to-goal/SKILL.md'),
        read: () => packageResource.read(import.meta.url, 'src/prompts/codemode-how-to-goal/SKILL.md'),
      },
    ],
    tools: [],
    commands: [
      {
        name: COMMAND_NAME,
        description: COMMAND_DESCRIPTION,
        async execute(args, execution) {
          const parsed = parseGoalCommand(args);
          if (typeof parsed === 'string') return notify(parsed, 'error');
          if (parsed.kind === 'show') return notify(goal ? goalSummary(goal) : 'No active goal.');
          if (!host.context.session.settingsSwitch || parsed.kind !== 'start') invalidate();
          const command = Effect.gen(function* () {
            const expectedRevision = revision;
            if (parsed.kind === 'start' || parsed.kind === 'edit') {
              let objective = parsed.objective;
              // '/goal edit --done ...' or '--clear-done' without an objective keeps the current one.
              const criteriaOnly =
                parsed.kind === 'edit' &&
                !objective &&
                (parsed.criteria !== undefined || parsed.clearCriteria === true);
              if (criteriaOnly) objective = requireGoal().text;
              if (!objective) {
                const value = yield* goalIo(() =>
                  execution.client.request({
                    kind: 'input',
                    title: t('goal.command.objective', 'Goal objective'),
                    multiline: true,
                  }),
                );
                objective = typeof value === 'string' ? value : '';
              }
              const error = validateObjective(objective);
              if (error) throw new Error(error);
              if (parsed.kind === 'start') {
                if ((yield* start(objective, parsed.tokenBudget, parsed.criteria)) === true)
                  yield* send(
                    {
                      localization: {
                        body: {
                          key: 'goal.notification.started',
                          fallback: 'Goal started.',
                        },
                      },
                    },
                    'info',
                  );
              } else {
                if (closed() || expectedRevision !== revision) return;
                fence();
                const previous = requireGoal();
                const criteria = parsed.clearCriteria ? undefined : (parsed.criteria ?? previous.criteria);
                const criteriaChanged = criteriaDigest(criteria) !== criteriaDigest(previous.criteria);
                goal = {
                  ...previous,
                  text: objective!,
                  blocker: undefined,
                  completionFailedOnce: undefined,
                  closeRequest: undefined,
                  pendingClosureApprovalId: undefined,
                  ...(parsed.tokenBudget === undefined ? {} : { tokenBudget: parsed.tokenBudget }),
                  // A new Definition of Done starts fresh: the last review judged the old criteria.
                  ...(criteriaChanged ? { criteria, lastReview: undefined } : {}),
                  updatedAt: Date.now(),
                };
                const edited = goal;
                yield* persist();
                if (closed() || goal !== edited) return;
                publishMode();
                yield* Effect.promise(() => resolveGoalReview());
                if (goal.status === 'active') {
                  runGoalId = goal.id;
                  if (!(yield* updateUsage(goal))) return;
                  yield* admit(buildObjectiveUpdatedPrompt(goal), true);
                } else
                  yield* send(
                    {
                      localization: {
                        body: {
                          key: 'goal.notification.updatedInactive',
                          fallback: 'Goal updated but remains {status}. Resume explicitly to execute it.',
                          vars: { status: goal.status },
                        },
                      },
                    },
                    'info',
                  );
              }
              return;
            }
            if (closed()) return;
            if (parsed.kind === 'pause') {
              if (requireGoal().status !== 'active') throw new Error('Only active goals can be paused.');
              const pausing = requireGoal();
              if (yield* updateUsage(pausing, () => expectedRevision === revision))
                yield* retain('paused', {
                  localization: { body: { key: 'goal.notification.paused', fallback: 'Goal paused.' } },
                });
              if (!closed() && goal?.id === pausing.id && goal.status === 'paused') requestRunAbort();
              return;
            }
            if (parsed.kind === 'resume') {
              const current = requireGoal();
              if (!isResumableGoalStatus(current.status))
                throw new Error(`Goal is ${current.status}; it cannot be resumed.`);
              if (!(yield* updateUsage(current, () => expectedRevision === revision))) return;
              if (current.tokenBudget !== undefined && current.tokensUsed >= current.tokenBudget)
                throw new Error('Goal token budget is still reached.');
              fence();
              goal = resetGoalSafetyEpoch(transitionGoal(current, 'active'));
              runGoalId = goal.id;
              const resuming = goal;
              yield* persist();
              if (closed() || goal !== resuming) return;
              yield* Effect.promise(() => resolveGoalReview());
              yield* selectMode(true);
              if (closed() || goal !== resuming || !selected()) return;
              const resumed = yield* Effect.exit(admit(buildResumePrompt(resuming, current.status), true));
              if (closed() || goal !== resuming) return;
              if (Exit.isSuccess(resumed)) {
                yield* send(
                  { localization: { body: { key: 'goal.notification.resumed', fallback: 'Goal resumed.' } } },
                  'info',
                );
              } else {
                const error = Cause.squash(resumed.cause);
                yield* retain('paused', {
                  localization: {
                    body: {
                      key: 'goal.notification.resumeFailed',
                      fallback: 'Goal resume failed: {error}',
                      vars: { error: errorText(error) },
                    },
                  },
                });
              }
              return;
            }
            if ((yield* end()) !== true) return;
            yield* send(
              { localization: { body: { key: 'goal.notification.cleared', fallback: 'Goal cleared.' } } },
              'info',
            );
          });
          await runGoal(command, invocation).catch((error: unknown) => notify(errorText(error), 'error'));
        },
      },
    ],
    hooks: [
      {
        event: 'session_ready',
        handle: () => {
          sessionReady = true;
          scheduleCheck();
        },
      },
      {
        event: 'session_start',
        handle: () => {
          shuttingDown = false;
          const epoch = runEpoch;
          return invoke(() =>
            Effect.gen(function* () {
              if (savedGoals) {
                const choices = yield* Effect.exit(savedGoalEffects(savedGoals).list());
                if (Exit.isSuccess(choices)) savedGoalChoices = choices.value;
                else {
                  const error = Cause.squash(choices.cause);
                  yield* send(
                    t('goal.savedGoals.loadFailed', 'Could not load saved goals: {error}', { error: errorText(error) }),
                    'warning',
                  );
                }
              }
              if (!closed() && runEpoch === epoch) yield* startSession();
            }),
          );
        },
      },
      {
        event: 'session_shutdown',
        handle: async () => {
          shuttingDown = true;
          sessionReady = false;
          fence();
          await invoke(() =>
            Effect.gen(function* () {
              if (goal?.status !== 'active') return;
              checkpointGoalActiveTime(goal, Date.now(), false);
              yield* persist();
            }),
          );
        },
      },
      {
        event: 'session_tree',
        name: 'fence-goal-navigation-start',
        stage: 'guard',
        handle: (event) => {
          if (event?.status === 'started') fence();
        },
      },
      {
        event: 'session_tree',
        name: 'restore-goal-navigation',
        stage: 'settle',
        handle: (event) => {
          if (event?.status === 'started') return;
          fence();
          return invoke(startSession);
        },
      },
      {
        // Keep invalidation unconditional, even when there is no active goal.
        when: { attribution: { kind: 'mode', name: 'goal' } },
        event: 'before_agent_start',
        handle(event) {
          invalidate();
          readyForCheck = false;
          if (!goal || goal.status !== 'active') return undefined;
          const prompt = typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
          return { systemPrompt: `${prompt}\n\n${buildGoalSystemPrompt(goal)}`.trim() };
        },
      },
      {
        event: 'agent_start',
        handle(event) {
          invalidate();
          runEpoch += 1;
          readyForCheck = false;
          blockedTurn = goal?.status === 'blocked' ? runEpoch : undefined;
          activeRunId = event.runId;
          runGoalId = goal?.status === 'active' ? goal.id : undefined;
          runAutomatic = pendingAutomatic;
          pendingAutomatic = false;
          runMessages = [];
          runToolAttempted = false;
        },
      },
      {
        event: 'message_end',
        handle: (event) => {
          if (event.message) runMessages.push(event.message);
        },
      },
      {
        event: 'tool_execution_start',
        handle: () => {
          runToolAttempted = true;
        },
      },
      {
        event: 'agent_settled',
        handle: settled,
      },
      {
        event: 'model_select',
        handle: () => {
          invalidate();
          scheduleCheck();
        },
      },
      {
        event: 'session_before_compact',
        handle: () => {
          compacting = true;
          invalidate();
        },
      },
      {
        event: 'session_compact',
        handle: () => {
          invalidate();
          compacting = false;
          scheduleCheck();
        },
      },
    ],
    dispose,
  };
}
