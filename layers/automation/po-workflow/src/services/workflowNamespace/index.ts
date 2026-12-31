import type { PoApprovalDescribeContext } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type {
  RemoteExecutionService,
  ExecutionAdmission,
  ExecutionControl,
  ExecutionObservation,
} from '@agimon-ai/po-core/sharedModels';
import type { PoWorkflowChildrenSession, PoWorkflowStepOutcomeSession } from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';
import { Effect } from 'effect';

import {
  DELETE_WORKFLOW_DEFINITION_TOOL_NAME,
  MAX_UNATTENDED_RECOVERIES,
  WORKFLOW_TOOLS_TOOL_NAME,
} from '../../constants/workflow';
import {
  WORKFLOW_CHILD_DECLARATIONS,
  WORKFLOW_DECLARATIONS,
  WORKFLOW_DELETE_DEFINITION_DECLARATION,
  WORKFLOW_STEP_DECLARATIONS,
} from '../../constants/workflowDeclarations';
import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import { workflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { StepCompleteInputSchema, StepFailInputSchema, StepFixInputSchema } from '../../schemas/stepDecision';
import { WorkflowRunRecordSchema } from '../../schemas/workflowEngine';
import { workflowToolJson } from '../../schemas/workflowSchema';
import {
  WorkflowChildStatusSchema,
  WorkflowChildrenSchema,
  WorkflowDeleteDefinitionSchema,
  WorkflowHelpRepairSchema,
  WorkflowReportCriteriaSchema,
  WorkflowRepairRunSchema,
  WorkflowRepairRecordJsonSchema,
  WorkflowSpawnChildSchema,
} from '../../schemas/workflowTools';
import { parseStepOutcome } from '../StepDecisionService';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { changesBudget, renderWorkflowEvidence } from '../workflowOperations';
import type {
  WorkflowLaunchAcknowledgement,
  WorkflowOperations,
  WorkflowRecoveryEvidence,
} from '../workflowOperations/type';

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

type ChildMethod = keyof typeof WORKFLOW_CHILD_DECLARATIONS;
const CHILD_SCHEMAS = {
  spawnChild: WorkflowSpawnChildSchema,
  childStatus: WorkflowChildStatusSchema,
  children: WorkflowChildrenSchema,
  reportCriteria: WorkflowReportCriteriaSchema,
  reviewArtifacts: WorkflowChildrenSchema,
  assignment: WorkflowChildrenSchema,
} as const;
const CHILD_TOOL_NAMES: Record<ChildMethod, string> = {
  spawnChild: 'workflow_spawn_child',
  childStatus: 'workflow_child_status',
  children: 'workflow_children',
  reportCriteria: 'workflow_report_criteria',
  reviewArtifacts: 'workflow_review_artifacts',
  assignment: 'workflow_assignment',
};

/** Shared validation and role selection for the namespace and direct tools. */
export function createWorkflowChildMethods(capability?: PoWorkflowChildrenSession) {
  const methods: Partial<Record<ChildMethod, (input?: unknown) => Promise<unknown>>> = {};
  if (capability?.role === 'lead' && capability.spawnChild) {
    methods.spawnChild = (input) => capability.spawnChild!(S.decodeUnknownSync(WorkflowSpawnChildSchema)(input));
  }
  if (capability?.role === 'lead' && capability.childStatus) {
    methods.childStatus = (input) => capability.childStatus!(S.decodeUnknownSync(WorkflowChildStatusSchema)(input));
  }
  if (capability?.role === 'lead' && capability.children) {
    methods.children = (input) => {
      S.decodeUnknownSync(WorkflowChildrenSchema)(input ?? {});
      return capability.children!();
    };
  }
  if (capability?.role === 'child' && capability.reportCriteria) {
    methods.reportCriteria = async (input) => {
      await capability.reportCriteria!(S.decodeUnknownSync(WorkflowReportCriteriaSchema)(input));
      return null;
    };
  }
  if (capability?.role === 'child' && capability.reviewArtifacts) {
    methods.reviewArtifacts = (input) => {
      S.decodeUnknownSync(WorkflowChildrenSchema)(input ?? {});
      return capability.reviewArtifacts!();
    };
  }
  if (capability?.role === 'child' && capability.assignment) {
    methods.assignment = (input) => {
      S.decodeUnknownSync(WorkflowChildrenSchema)(input ?? {});
      return capability.assignment!();
    };
  }
  return methods;
}

export function createWorkflowChildTools(options: {
  sessionId: string;
  capability?: PoWorkflowChildrenSession;
  assertAvailable(): void;
}): PoHeadlessTool[] {
  return Object.entries(createWorkflowChildMethods(options.capability)).map(([name, method]) => ({
    name: CHILD_TOOL_NAMES[name as ChildMethod],
    label: `Workflow ${name}`,
    description: WORKFLOW_CHILD_DECLARATIONS[name as ChildMethod],
    parameters: workflowToolJson(CHILD_SCHEMAS[name as ChildMethod]),
    mainAgentOnly: true,
    executionMode: 'serial',
    async execute(_toolCallId, input, signal, _onUpdate, context) {
      if (context.sessionId !== options.sessionId)
        throw new WorkflowAuthorizationError({
          message: 'Workflow child tools belong to another session.',
          code: 'WORKFLOW_CHILD_TOOLS_WRONG_SESSION',
        });
      signal?.throwIfAborted();
      options.assertAvailable();
      const result = JSON.parse(JSON.stringify((await method(input)) ?? null));
      signal?.throwIfAborted();
      options.assertAvailable();
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result };
    },
  }));
}

type StepMethod = keyof typeof WORKFLOW_STEP_DECLARATIONS;
const STEP_SCHEMAS = {
  context: WorkflowChildrenSchema,
  complete: StepCompleteInputSchema,
  fail: StepFailInputSchema,
  fix: StepFixInputSchema,
} as const;
const STEP_TOOL_NAMES: Record<StepMethod, string> = {
  context: 'workflow_context',
  complete: 'workflow_step_complete',
  fail: 'workflow_step_fail',
  fix: 'workflow_step_fix',
};

/** One parse, policy and store path for each outcome member and its direct tool. */
export function createWorkflowStepMethods(outcome?: PoWorkflowStepOutcomeSession) {
  const methods: Partial<Record<StepMethod, (input?: unknown) => Promise<unknown>>> = {};
  if (outcome === undefined) return methods;
  methods.context = (input) => {
    S.decodeUnknownSync(WorkflowChildrenSchema)(input ?? {});
    return outcome.context();
  };
  methods.complete = (input) => outcome.record(parseStepOutcome('complete', input));
  methods.fail = (input) => outcome.record(parseStepOutcome('fail', input));
  methods.fix = (input) => outcome.record(parseStepOutcome('fix', input));
  return methods;
}

/** Direct outcome tools for a step session without code mode; withdrawn while the namespace is bound. */
export function createWorkflowStepTools(options: {
  sessionId: string;
  outcome?: PoWorkflowStepOutcomeSession;
  assertAvailable(): void;
}): PoHeadlessTool[] {
  return Object.entries(createWorkflowStepMethods(options.outcome)).map(([name, method]) => ({
    name: STEP_TOOL_NAMES[name as StepMethod],
    label: `Workflow step ${name}`,
    description: WORKFLOW_STEP_DECLARATIONS[name as StepMethod],
    parameters: workflowToolJson(STEP_SCHEMAS[name as StepMethod]),
    mainAgentOnly: true,
    executionMode: 'serial',
    async execute(_toolCallId, input, signal, _onUpdate, context) {
      if (context.sessionId !== options.sessionId)
        throw new WorkflowAuthorizationError({
          message: 'Workflow step tools belong to another session.',
          code: 'WORKFLOW_STEP_TOOLS_WRONG_SESSION',
        });
      signal?.throwIfAborted();
      options.assertAvailable();
      const result = JSON.parse(JSON.stringify((await method(input)) ?? null));
      signal?.throwIfAborted();
      options.assertAvailable();
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result };
    },
  }));
}
/** Call cards omit assignments, binding values, feedback and reviewed artifact bodies. */
function childRecordArgs(name: string, input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return {};
  const value = input as Record<string, unknown>;
  if (name === 'validate' || name === 'requirements')
    return {
      workflowPath: value.workflowPath,
      inputKeys: Object.keys((value.inputs as object) ?? {}),
      envKeys: Object.keys((value.env as object) ?? {}),
    };
  if (name === 'spawnChild') return { job: value.job, inputKeys: Object.keys((value.inputs as object) ?? {}) };
  if (name === 'childStatus') return { invocationId: value.invocationId };
  if (name === 'reportCriteria') return { criteriaKeys: Object.keys((value.results as object) ?? {}) };
  return {};
}

/** The direct tool, and its action, whose card shows a member's call; the rest fall back to exec's own row. */
const CARD_TOOLS: Record<string, readonly [string, string?]> = {
  list: ['list_workflows'],
  launch: ['launch_workflow'],
  status: ['workflow_run', 'status'],
  pause: ['workflow_run', 'pause'],
  resume: ['workflow_run', 'resume'],
  stop: ['workflow_run', 'stop'],
  steer: ['workflow_run', 'steer'],
  listFailed: [WORKFLOW_TOOLS_TOOL_NAME, 'list-failed'],
  listRuns: [WORKFLOW_TOOLS_TOOL_NAME, 'list-runs'],
  inspectDefinition: [WORKFLOW_TOOLS_TOOL_NAME, 'inspect-definition'],
  deleteDefinition: [DELETE_WORKFLOW_DEFINITION_TOOL_NAME],
  recoveryEvidence: [WORKFLOW_TOOLS_TOOL_NAME, 'recovery-evidence'],
  recover: [WORKFLOW_TOOLS_TOOL_NAME, 'recover'],
};

function recordedArgs(input: unknown, action: string | undefined): Record<string, unknown> {
  const value = typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {};
  try {
    return { ...(JSON.parse(JSON.stringify(value)) as Record<string, unknown>), ...(action ? { action } : {}) };
  } catch {
    return action ? { action } : {};
  }
}

/** What the matching direct tool returns: a launch's message, rendered evidence, or the JSON value. */
function recordedResult(member: string, value: unknown): { content: unknown[]; details: unknown } {
  let text: string;
  try {
    text =
      member === 'launch' || member === 'recover'
        ? (value as WorkflowLaunchAcknowledgement).message
        : member === 'recoveryEvidence'
          ? renderWorkflowEvidence(value as WorkflowRecoveryEvidence)
          : JSON.stringify(value, null, 2);
  } catch {
    // An unexpected shape still shows as JSON rather than failing the call it describes.
    text = JSON.stringify(value ?? null, null, 2);
  }
  return { content: [{ type: 'text', text }], details: value };
}

/** Refuse facts the gate would clip rather than silently hiding part of a change. */
function approvalDetail(label: string, value: string) {
  if (label.length > 60 || value.length > 300)
    throw new WorkflowConfigurationError({
      message: 'Workflow approval detail is too long to represent safely.',
      code: 'WORKFLOW_APPROVAL_DETAIL_TOO_LONG',
    });
  return { label, value };
}

/** Keep the stored replacement identical to the record validation execution uses. */
function resolveRepair(input: unknown) {
  const repair = S.decodeUnknownSync(WorkflowRepairRunSchema)(input);
  if (repair.record !== undefined) {
    S.decodeUnknownSync(WorkflowRepairRecordJsonSchema)(repair.record);
    repair.record = S.decodeUnknownSync(WorkflowRunRecordSchema)(repair.record);
  }
  return repair;
}

/** Show each changed field, including fields removed by a full record replacement. */
async function describeRepair(input: unknown, operations: WorkflowOperations, isHelpActive: () => boolean) {
  const repair = resolveRepair(input);
  if (repair.fix !== undefined && repair.fix !== null && repair.fix.length > 65_536)
    throw new WorkflowConfigurationError({
      message: 'Replacement fix.md exceeds the approval content limit.',
      code: 'WORKFLOW_REPAIR_CONTENT_TOO_LARGE',
    });
  if (repair.fix !== undefined && repair.fix !== null && repair.remove?.includes('fix.md'))
    throw new WorkflowConfigurationError({
      message: 'Cannot approve both replacing and removing fix.md.',
      code: 'WORKFLOW_REPAIR_CONFLICTING_FIX',
    });
  const details = [
    approvalDetail('Run', repair.runKey),
    approvalDetail('Workspace', repair.workspace),
    approvalDetail('Stage', repair.stage),
    approvalDetail('Reason', repair.reason),
  ];
  if (repair.record !== undefined) {
    const states = (await operations.inspectRun({ runKey: repair.runKey, workspace: repair.workspace })).filter(
      (state) => state.stage === repair.stage,
    );
    if (states.length !== 1 || states[0]!.revision !== repair.revision)
      throw new WorkflowConfigurationError({
        message: 'Repair target changed or is ambiguous; inspect it again.',
        code: 'WORKFLOW_REPAIR_TARGET_CHANGED',
      });
    const raw = states[0]!.files['run.json'];
    if (raw === undefined)
      throw new WorkflowConfigurationError({
        message: 'Cannot safely compare a missing run record.',
        code: 'WORKFLOW_REPAIR_RECORD_MISSING',
      });
    const before = S.decodeUnknownSync(WorkflowRepairRecordJsonSchema)(JSON.parse(raw));
    const after = S.decodeUnknownSync(WorkflowRepairRecordJsonSchema)(repair.record);
    if (!isHelpActive() && changesBudget(before as Parameters<typeof changesBudget>[0], after))
      throw new WorkflowAuthorizationError({
        message: 'Lowering a workflow budget needs Help mode.',
        code: 'WORKFLOW_REPAIR_HELP_MODE_REQUIRED',
      });
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const oldValue = Object.hasOwn(before, key) ? JSON.stringify(before[key]) : '(not set)';
      const newValue = Object.hasOwn(after, key) ? JSON.stringify(after[key]) : '(not set)';
      if (oldValue !== newValue) details.push(approvalDetail(key, `${oldValue} → ${newValue}`));
    }
  }
  if (repair.fix !== undefined)
    details.push(approvalDetail('fix.md', repair.fix === null ? 'Remove' : 'Replace with the exact content below'));
  for (const file of repair.remove ?? []) details.push(approvalDetail(file, 'Remove'));
  if (repair.force) details.push(approvalDetail('Force', 'Allow repair even if the run process is still alive.'));
  if (details.length > 12)
    throw new WorkflowConfigurationError({
      message: 'Too many repair changes to represent safely in an approval.',
      code: 'WORKFLOW_REPAIR_TOO_MANY_CHANGES',
    });
  return {
    source: 'Workflow',
    title: clip(`Repair workflow run ${repair.runKey}`, 120),
    summary:
      'Repair the selected run state and apply the changes listed below. The repair requires the inspected revision to remain unchanged.',
    details,
    ...(typeof repair.fix === 'string' ? { content: repair.fix } : {}),
  };
}

/** What the person approves when a failed run is given up. */
async function describeAbandon(input: unknown, operations: WorkflowOperations) {
  const target = await operations.abandonTarget(input);
  return {
    source: 'Workflow',
    title: clip(`Abandon workflow run ${target.runKey}`, 120),
    summary:
      'Give up this failed run and ask its coordinator to release its lock. The run can never be recovered afterwards.',
    details: [
      approvalDetail('Run', target.runKey),
      approvalDetail('Workspace', target.workspace),
      approvalDetail('Job', target.job ?? 'No job recorded'),
      approvalDetail('Last error', clip(target.error ?? 'No cause recorded', 300)),
      approvalDetail('Lock held', target.lockHeld ? 'Yes (coordinator will be asked to release it)' : 'No'),
    ],
  };
}

/** What the person approves once a run has used the recoveries its owner may start alone. */
async function describeRecover(input: unknown, operations: WorkflowOperations, isHelpActive: () => boolean) {
  const target = await operations.recoverTarget(input);
  return {
    source: 'Workflow',
    title: clip(`Recover workflow run ${target.runKey} again`, 120),
    summary: `This run has already been recovered ${String(target.recoveries)} times. Approve to let it be recovered once more.`,
    details: [
      approvalDetail('Run', target.runKey),
      approvalDetail('Workspace', target.workspace),
      approvalDetail('Job', target.job ?? 'No job recorded'),
      ...(target.restartFrom ? [approvalDetail('Restart from', target.restartFrom)] : []),
      approvalDetail('Last error', clip(target.error ?? 'No cause recorded', 300)),
      approvalDetail('Attempt', target.runId ?? 'Not recorded'),
      ...(target.effectiveRunner ? [approvalDetail('Runner', target.effectiveRunner)] : []),
      approvalDetail('Dry run', target.effectiveDryRun ? 'Yes (preview only)' : 'No'),
      ...(isHelpActive()
        ? [approvalDetail('YAML edits', 'Help mode is active; workflow YAML edits will be adopted.')]
        : []),
      ...(target.previousOwnerSessionId
        ? [
            approvalDetail(
              'Ownership',
              `Transfers PO_SESSION_ID from dead session ${target.previousOwnerSessionId} to this session`,
            ),
          ]
        : []),
    ],
  };
}

/** Record fields that bind a run to a person or policy; changing them always needs that person. */
const IDENTITY_RECORD_KEYS = ['allocation', 'admission', 'identities'];

/** Mutating workflow namespace members require the main agent (never a subagent). */
const MUTATING_WORKFLOW_MEMBERS: readonly string[] = [
  'place',
  'remoteReceipt',
  'remoteObserve',
  'remoteControl',
  'launch',
  'pause',
  'resume',
  'stop',
  'steer',
  'recover',
  'abandon',
  'repairRun',
  'helpRepair',
  'deleteDefinition',
  'spawnChild',
  'reportCriteria',
  'complete',
  'fail',
  'fix',
];

function isForcedRepair(input: unknown): boolean {
  return (input as { force?: unknown } | null)?.force === true;
}

// ponytail: any record carrying an identity field counts as touching it. Upgrade path: compare against inspectRun.
function touchesIdentity(input: unknown): boolean {
  const record = (input as { record?: unknown } | null)?.record;
  return (
    typeof record === 'object' && record !== null && IDENTITY_RECORD_KEYS.some((key) => Object.hasOwn(record, key))
  );
}

/** The approvals the namespace members and their direct-tool actions share. */
export function workflowApprovalPolicies(isHelpActive: () => boolean, operations: WorkflowOperations) {
  return {
    steer: {
      requirement: 'human' as const,
      applies: (_input: unknown, context?: PoApprovalDescribeContext) => !isHelpActive() || Boolean(context?.delegated),
      async resolve([input]: readonly unknown[]) {
        return [(await operations.steerTarget(input)).pinned];
      },
      async describe(input: unknown) {
        const { pinned, label } = await operations.steerTarget(input);
        return {
          source: 'Workflow',
          title: 'Steer a running workflow step?',
          summary: 'Send this guidance to the running assistant session.',
          details: [
            approvalDetail('Why', pinned.reason),
            approvalDetail('Run', pinned.runKey + ' (' + pinned.expectedRunId + ')'),
            approvalDetail('Workspace', pinned.workspace),
            approvalDetail('Step', (label ?? 'Assistant') + ' (' + pinned.expectedStepSessionId + ')'),
          ],
          content: pinned.message,
        };
      },
    },
    recover: {
      requirement: 'human' as const,
      // Pins the workspace and the exact failed attempt the person approves, so replay recovers that one and no other.
      async resolve([input]: unknown[]) {
        const {
          job: _job,
          error: _error,
          recoveries: _recoveries,
          runId,
          effectiveDryRun: _effectiveDryRun,
          effectiveRunner: _effectiveRunner,
          previousOwnerSessionId: _previousOwnerSessionId,
          ...pinned
        } = await operations.recoverTarget(input);
        return [{ ...pinned, ...(runId ? { expectedRunId: runId } : {}) }];
      },
      describe: (input: unknown) => describeRecover(input, operations, isHelpActive),
      // A run's first recoveries are its owner's to make, and a dry run changes nothing. Help mode lifts none.
      async applies(input: unknown) {
        const target = await operations.recoverTarget(input);
        return (
          !target.effectiveDryRun &&
          (target.restartFrom !== undefined || target.recoveries >= MAX_UNATTENDED_RECOVERIES)
        );
      },
    },
    helpRepair: {
      requirement: 'human' as const,
      resolve: ([input]: unknown[]) => [S.decodeUnknownSync(WorkflowHelpRepairSchema)(input)],
      describe(input: unknown) {
        const repair = S.decodeUnknownSync(WorkflowHelpRepairSchema)(input);
        return {
          source: 'Workflow',
          title: `Adjust recovery limits for ${repair.runKey}?`,
          summary:
            'Change the failed run at the specified revision. This can allow additional attempts. Recovery is separate.',
          content: JSON.stringify(repair, null, 2),
        };
      },
    },
    repairRun: {
      requirement: 'human' as const,
      resolve: ([input]: unknown[]) => [resolveRepair(input)],
      describe: (input: unknown) => describeRepair(input, operations, isHelpActive),
      // Help mode lifts the approval, except for delegated/background calls, forced overwrites, or identity changes.
      applies: (input: unknown, context?: PoApprovalDescribeContext) =>
        !isHelpActive() || Boolean(context?.delegated) || touchesIdentity(input) || isForcedRepair(input),
    },
    abandon: {
      requirement: 'human' as const,
      async resolve([input]: unknown[]) {
        const { runKey, workspace, runId } = await operations.abandonTarget(input);
        return [{ runKey, workspace, ...(runId ? { expectedRunId: runId } : {}) }];
      },
      describe: (input: unknown) => describeAbandon(input, operations),
    },
    deleteDefinition: {
      requirement: 'human' as const,
      async resolve([input]: unknown[]) {
        const { source, key, sha256 } = await operations.deleteDefinitionTarget(input);
        return [{ source, key, expectedSha256: sha256 }];
      },
      describe(input: unknown) {
        const { source, key, expectedSha256 } = S.decodeUnknownSync(WorkflowDeleteDefinitionSchema)(input);
        return {
          source: 'Workflow',
          title: clip(`Delete stored workflow ${key}`, 120),
          summary: 'Delete one stored workflow definition. Repository files and run history are unchanged.',
          details: [
            approvalDetail('Source', source),
            approvalDetail('Definition', key),
            ...(expectedSha256 ? [approvalDetail('SHA-256', expectedSha256)] : []),
            approvalDetail(
              'Recovery',
              'This operation removes the file without creating a backup or providing an undo.',
            ),
          ],
        };
      },
    },
  };
}

/** A run borrows the session's operations; ending exec never stops a committed workflow. */
export function createWorkflowNamespace(options: {
  remote?: RemoteExecutionService;
  sessionId: string;
  cwd: string;
  operations: WorkflowOperations;
  storedDefinitions?: boolean;
  children?: PoWorkflowChildrenSession;
  outcome?: PoWorkflowStepOutcomeSession;
  signal?: AbortSignal;
  invocation?: WorkflowInvocation;
  assertAvailable(): void;
  /** Live Help mode of this session; absent means strict. */
  isHelpActive?: () => boolean;
}): PoCodemodeNamespace {
  const isHelpActive = options.isHelpActive ?? (() => false);
  const childMethods = createWorkflowChildMethods(options.children);
  const childNames = new Set(Object.keys(childMethods));
  const stepMethods = createWorkflowStepMethods(options.outcome);
  const stepNames = new Set(Object.keys(stepMethods));
  const { deleteDefinition, ...otherApprovals } = workflowApprovalPolicies(isHelpActive, options.operations);
  const remote = options.remote;
  const declarations = [
    ...(remote
      ? [
          '/** Explicit remote placement only. Reuse attemptId only with identical input. No local env or credentials. */',
          'place(input:{attemptId:string;workspaceId:string;placement:{mode:"auto"}|{mode:"host";target:{networkId:string;hostId:string}};definition:{source:string;key:string};revision:string;job?:string}):Promise<unknown>;',
          '/** Reconcile after disconnect. Null is unknown, not permission to relaunch. Registered is not completed. */',
          'remoteReceipt(attemptId:string):Promise<unknown>;',
          '/** Pass the opaque cursor back unchanged. A snapshot refreshes status on change or cursor expiry. */',
          'remoteObserve(input:{attemptId:string;cursor?:string;limit?:number}):Promise<{events:readonly string[];cursor?:string;snapshot?:string}>;',
          '/** Use the registered generation and a distinct controlId per action. Retry the identical request only. */',
          'remoteControl(input:{attemptId:string;generation:number;controlId:string;action:"pause"|"resume"|"cancel"|"steer";message?:string}):Promise<void>;',
        ]
      : []),
    ...(options.storedDefinitions ? [WORKFLOW_DELETE_DEFINITION_DECLARATION] : []),
    ...Object.keys(childMethods).map((name) => WORKFLOW_CHILD_DECLARATIONS[name as ChildMethod]),
    ...Object.keys(stepMethods).map((name) => WORKFLOW_STEP_DECLARATIONS[name as StepMethod]),
  ].join('\n  ');
  return {
    name: 'workflow',
    access: {
      caller: 'main',
      effect: 'write',
      members: {
        list: { effect: 'read' },
        requirements: { effect: 'read' },
        validate: { effect: 'read' },
        status: { effect: 'read' },
        listFailed: { effect: 'read' },
        listRuns: { effect: 'read' },
        inspectDefinition: { effect: 'read' },
        recoveryEvidence: { effect: 'read' },
        inspectRun: { effect: 'read' },
        inspectStep: { effect: 'read' },
      },
    },
    summary:
      'Discover, validate and launch YAML workflows, inspect runs, request generation-checked controls, and recover failed runs from evidence.',
    declarations: declarations
      ? WORKFLOW_DECLARATIONS.replace(/\n\};$/u, `\n  ${declarations}\n};`)
      : WORKFLOW_DECLARATIONS,
    portable: true,
    approval: options.storedDefinitions ? { ...otherApprovals, deleteDefinition } : otherApprovals,
    bind(run) {
      if (run.sessionId !== options.sessionId)
        throw new WorkflowAuthorizationError({
          message: 'Workflow namespace belongs to another session.',
          code: 'WORKFLOW_NAMESPACE_WRONG_SESSION',
        });
      const disposed = new AbortController();
      run.onDispose(() =>
        disposed.abort(
          new WorkflowLifecycleError({
            message: 'Workflow namespace run is disposed.',
            code: 'WORKFLOW_NAMESPACE_DISPOSED',
          }),
        ),
      );
      const signal = AbortSignal.any([run.signal, disposed.signal, ...(options.signal ? [options.signal] : [])]);
      const invoke = async (name: string, action: () => Promise<unknown>) => {
        signal.throwIfAborted();
        options.assertAvailable();
        if (MUTATING_WORKFLOW_MEMBERS.includes(name) && run.caller !== 'main')
          throw new WorkflowAuthorizationError({
            message: `workflow.${name} needs the main agent.`,
            code: 'WORKFLOW_NAMESPACE_MAIN_AGENT_REQUIRED',
          });
        const result = options.invocation
          ? await runWorkflowBoundary(
              options.invocation,
              `namespace.${name}`,
              Effect.tryPromise({ try: action, catch: workflowBoundaryFailure }),
              { signal },
            )
          : await action();
        signal.throwIfAborted();
        options.assertAvailable();
        return JSON.parse(JSON.stringify(result ?? null));
      };
      const members: Record<string, unknown> = Object.create(null);
      if (remote) {
        const receipt = async (attemptId: string) => {
          const value = await remote.read(attemptId);
          signal.throwIfAborted();
          options.assertAvailable();
          if (
            value &&
            (value.attemptId !== attemptId || (value.state === 'registered' && value.ref.kind !== 'workflow'))
          )
            throw new WorkflowLifecycleError({
              message: 'Workflow unavailable.',
              code: 'WORKFLOW_REMOTE_UNAVAILABLE',
            });
          return value;
        };
        members.place = (input: Extract<ExecutionAdmission, { kind: 'workflow' }>) =>
          invoke('place', () => remote.admit({ ...input, kind: 'workflow' }));
        members.remoteReceipt = (id: string) => invoke('remoteReceipt', () => receipt(id));
        members.remoteObserve = (input: ExecutionObservation) =>
          invoke('remoteObserve', async () => {
            const request = structuredClone(input);
            if ((await receipt(request.attemptId))?.state !== 'registered')
              throw new WorkflowLifecycleError({
                message: 'Workflow unavailable.',
                code: 'WORKFLOW_REMOTE_UNAVAILABLE',
              });
            return remote.observe(request);
          });
        members.remoteControl = (input: ExecutionControl) =>
          invoke('remoteControl', async () => {
            const request = structuredClone(input);
            const current = await receipt(request.attemptId);
            if (current?.state !== 'registered' || current.generation !== request.generation)
              throw new WorkflowLifecycleError({
                message: 'Workflow unavailable.',
                code: 'WORKFLOW_REMOTE_UNAVAILABLE',
              });
            return remote.control(request);
          });
      }
      members.list = (input?: unknown) => invoke('list', () => options.operations.list(input, options.cwd, signal));
      members.requirements = (input: unknown) =>
        invoke('requirements', () => options.operations.requirements(input, options.cwd, signal));
      members.validate = (input: unknown) =>
        invoke('validate', () => options.operations.validate(input, options.cwd, signal));
      members.launch = (input: unknown) =>
        invoke('launch', () => options.operations.launch(input, options.cwd, signal));
      members.status = (input: unknown) => invoke('status', () => options.operations.status(input, signal));
      members.pause = (input: unknown) => invoke('pause', () => options.operations.pause(input, signal));
      members.resume = (input: unknown) => invoke('resume', () => options.operations.resume(input, signal));
      members.stop = (input: unknown) => invoke('stop', () => options.operations.stop(input, signal));
      members.steer = (input: unknown) =>
        invoke('steer', () =>
          options.operations.steer(input, signal, { approvedCall: Boolean(run.approvedCall), source: 'namespace' }),
        );
      members.listFailed = (input?: unknown) =>
        invoke('listFailed', () => options.operations.listFailed(input, signal));
      members.listRuns = (input?: unknown) => invoke('listRuns', () => options.operations.listRuns(input, signal));
      members.inspectDefinition = (input: unknown) =>
        invoke('inspectDefinition', () => options.operations.inspectDefinition(input, options.cwd, signal));
      if (options.storedDefinitions)
        members.deleteDefinition = (input: unknown) =>
          invoke('deleteDefinition', () => options.operations.deleteDefinition(input, signal));
      members.recoveryEvidence = (input: unknown) =>
        invoke('recoveryEvidence', () => options.operations.recoveryEvidence(input, signal));
      members.recover = (input: unknown) => invoke('recover', () => options.operations.recover(input, signal));
      members.abandon = (input: unknown) => invoke('abandon', () => options.operations.abandon(input, signal));
      members.inspectRun = (input: unknown) => invoke('inspectRun', () => options.operations.inspectRun(input, signal));
      members.inspectStep = (input: unknown) =>
        invoke('inspectStep', () => options.operations.inspectStep(input, signal));
      members.repairRun = (input: unknown) => invoke('repairRun', () => options.operations.repairRun(input, signal));
      members.helpRepair = (input: unknown) => invoke('helpRepair', () => options.operations.helpRepair(input, signal));
      for (const [name, method] of Object.entries(childMethods))
        members[name] = (input?: unknown) => invoke(name, () => method(input));
      for (const [name, method] of Object.entries(stepMethods))
        members[name] = (input?: unknown) => invoke(name, () => method(input));
      // Every call is reported to exec, which draws it with the workflow tool card that takes the same input.
      for (const [name, member] of Object.entries(members)) {
        const call = member as (input?: unknown) => Promise<unknown>;
        const [tool, action] = stepNames.has(name)
          ? [STEP_TOOL_NAMES[name as StepMethod]]
          : (CARD_TOOLS[name] ?? ['workflow']);
        members[name] = async (input?: unknown) => {
          const started = Date.now();
          const childCall = childNames.has(name);
          // Outcome reasons and the run context may carry prompt bodies: cards show none of it.
          const placement = name === 'place' || name.startsWith('remote');
          const redacted = placement || childCall || stepNames.has(name);
          const base = {
            name: `workflow.${name}`,
            tool,
            args: placement
              ? {}
              : childCall || name === 'validate' || name === 'requirements'
                ? childRecordArgs(name, input)
                : stepNames.has(name)
                  ? {}
                  : recordedArgs(input, action),
          };
          let value: unknown;
          try {
            value = await call(input);
          } catch (error) {
            const message = childCall
              ? 'Workflow child request failed.'
              : error instanceof Error
                ? error.message
                : String(error);
            const text = name === 'launch' ? message : JSON.stringify({ error: message }, null, 2);
            run.record?.({
              ...base,
              ok: false,
              ms: Date.now() - started,
              error: message,
              result: { content: [{ type: 'text', text }] },
            });
            throw error;
          }
          // Outside the try: drawing the card must never turn a completed call into a failure.
          run.record?.({
            ...base,
            ok: true,
            ms: Date.now() - started,
            result: recordedResult(name, redacted ? { redacted: true } : value),
          });
          return value;
        };
      }
      return members;
    },
  };
}
