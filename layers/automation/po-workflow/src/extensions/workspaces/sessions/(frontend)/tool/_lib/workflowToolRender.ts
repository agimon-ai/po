import type { t as Translate, ToolMessageRenderProps, ToolResultView } from '@agimon-ai/po-core/web';
import type { MessageLine, MessageLineTone } from '@agimon-ai/po-web-components';

/**
 * The cockpit half of src/tui/workflow/workflowToolRender.ts: the same
 * result shapes reduced to a list of toned lines, so the React cards stay a
 * thin mapping and the parsing is testable without a DOM. Kept in step with
 * the TUI by hand; the two share no code because web/ may not import src/tui.
 */

export type WorkflowToolName =
  | 'launch_workflow'
  | 'list_workflows'
  | 'workflow_requirements'
  | 'workflow_run'
  | 'workflow_tools'
  | 'scaffold_workflow'
  | 'workflow_delete_definition';

/** The toned lines the shared MessageLines draws; the vocabulary is the components package's. */
export type LineTone = MessageLineTone;
export type ToolLine = MessageLine;

export interface WorkflowCallSummary {
  action: string;
  target?: string;
  metadata: string[];
}

export interface WorkflowRenderOptions {
  expanded: boolean;
  isError: boolean;
  isPartial: boolean;
}

type JsonRecord = Record<string, unknown>;

interface WorkflowState {
  tone: LineTone;
  glyph: string;
  label: string;
}

interface WorkflowCatalogItem {
  description: string;
  name: string;
  path: string;
  tags: string[];
}

interface WorkflowCatalog {
  directory?: string;
  page: number;
  pageSize: number;
  tags: Array<{ count: number; tag: string }>;
  total: number;
  totalPages: number;
  workflows: WorkflowCatalogItem[];
}

interface EvidenceSection {
  body: string[];
  name: string;
}

const COLLAPSED_CATALOG_ROWS = 6;
const COLLAPSED_DETAIL_LINES = 8;
const PARTIAL_DETAIL_LINES = 4;

export const WORKFLOW_TOOL_NAMES: readonly WorkflowToolName[] = [
  'list_workflows',
  'workflow_requirements',
  'launch_workflow',
  'workflow_run',
  'workflow_tools',
  'workflow_delete_definition',
  'scaffold_workflow',
];

/** The card's tool, with any other name read as workflow_run, as the web card always has. */
export function workflowToolName(name: string): WorkflowToolName {
  return WORKFLOW_TOOL_NAMES.includes(name as WorkflowToolName) ? (name as WorkflowToolName) : 'workflow_run';
}

function asRecord(value: unknown): JsonRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as JsonRecord;
}

function inlineText(value: string): string {
  let normalized = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    normalized += code <= 31 || code === 127 ? ' ' : character;
  }
  return normalized.replace(/\s+/gu, ' ').trim();
}

function readString(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value !== 'string') return undefined;
  return inlineText(value) || undefined;
}

function readNumber(record: JsonRecord | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readBoolean(record: JsonRecord | undefined, key: string): boolean | undefined {
  const value = record?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readStringArray(record: JsonRecord | undefined, key: string): string[] {
  const value = record?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function parseJsonRecord(text: string | undefined): JsonRecord | undefined {
  if (!text) return undefined;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    // Not every workflow result is JSON; the plain-text shapes fall through.
    return undefined;
  }
}

function textBlocks(result: ToolResultView | null): string[] {
  if (!result) return [];
  return result.content.flatMap((item) => {
    const record = asRecord(item);
    return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
  });
}

function detailLines(result: ToolResultView | null): string[] {
  return textBlocks(result)
    .flatMap((block) => block.split('\n'))
    .map((entry) => entry.trimEnd())
    .filter((entry) => entry.length > 0);
}

function firstPayload(result: ToolResultView | null): JsonRecord | undefined {
  return parseJsonRecord(textBlocks(result)[0]);
}

function line(text: string, tone: LineTone, extra: Omit<ToolLine, 'text' | 'tone'> = {}): ToolLine {
  return { text, tone, ...extra };
}

function labelValue(label: string, value: string): ToolLine {
  return line(`${label} ${value}`, 'text');
}

function hiddenLine(t: typeof Translate, count: number): ToolLine {
  return line(t('workflow.result.more', '… {count} more', { count }), 'dim');
}

function targetScope(args: JsonRecord): string | undefined {
  const runKey = readString(args, 'runKey');
  if (!runKey) return undefined;
  const workspace = readString(args, 'workspace');
  return workspace ? `${workspace}/${runKey}` : runKey;
}

function toolAction(toolName: WorkflowToolName, args: JsonRecord): string {
  if (toolName === 'list_workflows') return 'list';
  if (toolName === 'workflow_requirements') return 'requirements';
  if (toolName === 'launch_workflow') return 'launch';
  if (toolName === 'scaffold_workflow') return 'scaffold';
  if (toolName === 'workflow_delete_definition') return 'delete';
  return readString(args, 'action') ?? 'run';
}

function toolTarget(toolName: WorkflowToolName, args: JsonRecord): string | undefined {
  if (toolName === 'list_workflows') return readString(args, 'directory');
  if (toolName === 'launch_workflow' || toolName === 'workflow_requirements') return readString(args, 'workflowPath');
  if (toolName === 'scaffold_workflow') return readString(args, 'path');
  if (toolName === 'workflow_delete_definition') {
    const key = readString(args, 'key');
    const source = readString(args, 'source');
    return key && source ? `${source}:${key}` : key;
  }
  return targetScope(args);
}

/** Human-friendly local date/time formatting for workflow tool timestamps, falling back to raw input when unparseable. */
export function formatToolTimestamp(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Date(parsed).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusTimestamp(value: string): string {
  return formatToolTimestamp(value);
}

/** Human-readable card title for each workflow tool, replacing raw snake_case and duplicate verbs. */
export function workflowToolTitle(t: typeof Translate, toolName: WorkflowToolName, args: JsonRecord): string {
  if (toolName === 'list_workflows') return t('workflow.tool.title.listWorkflows', 'List workflows');
  if (toolName === 'workflow_requirements') return t('workflow.tool.title.requirements', 'Workflow requirements');
  if (toolName === 'launch_workflow') return t('workflow.tool.title.launch', 'Launch workflow');
  if (toolName === 'scaffold_workflow') return t('workflow.tool.title.scaffold', 'Scaffold workflow');
  if (toolName === 'workflow_delete_definition') return t('workflow.tool.title.delete', 'Delete workflow');
  if (toolName === 'workflow_tools') return t('workflow.tool.title.tools', 'Workflow tools');
  switch (readString(args, 'action')) {
    case 'status':
      return t('workflow.tool.title.status', 'Workflow status');
    case 'tail':
      return t('workflow.tool.title.tail', 'Workflow tail');
    case 'follow':
      return t('workflow.tool.title.follow', 'Follow workflow');
    case 'open':
      return t('workflow.tool.title.open', 'Open workflow');
    case 'pause':
      return t('workflow.tool.title.pause', 'Pause workflow');
    case 'resume':
      return t('workflow.tool.title.resume', 'Resume workflow');
    case 'stop':
      return t('workflow.tool.title.stop', 'Stop workflow');
    case 'steer':
      return t('workflow.tool.title.steer', 'Steer step');
    case 'recover':
      return t('workflow.tool.title.recover', 'Recover workflow');
    case 'recovery-evidence':
      return t('workflow.tool.title.recoveryEvidence', 'Recovery evidence');
    case 'list-failed':
      return t('workflow.tool.title.listFailed', 'Failed runs');
    case 'validate':
      return t('workflow.tool.title.validate', 'Validate workflow');
    case 'abandon':
      return t('workflow.tool.title.abandon', 'Abandon run');
    case 'inspect-run':
      return t('workflow.tool.title.inspectRun', 'Inspect run');
    case 'repair-run':
      return t('workflow.tool.title.repairRun', 'Repair run');
    case 'help-repair':
      return t('workflow.tool.title.helpRepair', 'Help repair');
    case 'list-runs':
      return t('workflow.tool.title.listRuns', 'List runs');
    case 'inspect-definition':
      return t('workflow.tool.title.inspectDefinition', 'Inspect workflow');
    default:
      return t('workflow.tool.title.run', 'Workflow run');
  }
}

/** Compact human target for the tool card header (hiding raw workspace prefixes and full yaml paths). */
export function workflowToolHeaderTarget(toolName: WorkflowToolName, args: JsonRecord): string | undefined {
  if (toolName === 'launch_workflow' || toolName === 'workflow_requirements') {
    const path = readString(args, 'workflowPath');
    return path ? workflowNameFromPath(path) : undefined;
  }
  if (toolName === 'workflow_run') {
    return readString(args, 'runKey');
  }
  return toolTarget(toolName, args);
}

function workflowNameFromPath(path: string | undefined): string {
  if (!path) return 'workflow';
  const filename = path.split('/').at(-1) ?? path;
  return filename.replace(/\.workflow\.ya?ml$/u, '') || filename;
}

function callActionLabel(t: typeof Translate, action: string): string {
  switch (action) {
    case 'list':
      return t('workflow.call.list', 'list');
    case 'requirements':
      return t('workflow.call.requirements', 'requirements');
    case 'launch':
      return t('workflow.call.launch', 'launch');
    case 'scaffold':
      return t('workflow.call.scaffold', 'scaffold');
    case 'delete':
      return t('workflow.ui.delete.lowercase', 'delete');
    case 'run':
      return t('workflow.call.run', 'run');
    case 'status':
      return t('workflow.call.status', 'status');
    case 'tail':
      return t('workflow.call.tail', 'tail');
    case 'follow':
      return t('workflow.call.follow', 'follow');
    case 'open':
      return t('workflow.call.open', 'open');
    case 'pause':
      return t('workflow.call.pause', 'pause');
    case 'resume':
      return t('workflow.call.resume', 'resume');
    case 'stop':
      return t('workflow.call.stop', 'stop');
    case 'steer':
      return t('workflow.call.steer', 'steer');
    case 'recover':
      return t('workflow.call.recover', 'recover');
    case 'recovery-evidence':
      return t('workflow.call.recoveryEvidence', 'recovery-evidence');
    case 'list-failed':
      return t('workflow.call.listFailed', 'list-failed');
    case 'validate':
      return t('workflow.call.validate', 'validate');
    case 'abandon':
      return t('workflow.call.abandon', 'abandon');
    case 'inspect-run':
      return t('workflow.call.inspectRun', 'inspect-run');
    case 'repair-run':
      return t('workflow.call.repairRun', 'repair-run');
    case 'help-repair':
      return t('workflow.call.helpRepair', 'help-repair');
    case 'list-runs':
      return t('workflow.call.listRuns', 'list-runs');
    case 'inspect-definition':
      return t('workflow.call.inspectDefinition', 'inspect-definition');
    default:
      return action;
  }
}

function callMetadata(t: typeof Translate, toolName: WorkflowToolName, args: JsonRecord): string[] {
  const values: string[] = [];

  if (toolName === 'list_workflows') {
    const page = readNumber(args, 'page');
    const pageSize = readNumber(args, 'pageSize');
    if (page !== undefined) values.push(t('workflow.call.page', 'page {page}', { page }));
    if (pageSize !== undefined) values.push(t('workflow.call.pageSize', '{count}/page', { count: pageSize }));
    if (readString(args, 'filter')) values.push(t('workflow.call.filtered', 'filtered'));
    const count = readStringArray(args, 'tags').length;
    if (count > 0)
      values.push(
        count === 1
          ? t('workflow.call.tags.one', '{count} tag', { count })
          : t('workflow.call.tags.many', '{count} tags', { count }),
      );
  } else if (toolName === 'launch_workflow') {
    const job = readString(args, 'job');
    const runner = readString(args, 'runner');
    const workspace = readString(args, 'workspace');
    const inputCount = Object.keys(asRecord(args.inputs) ?? {}).length;
    const environmentCount = Object.keys(asRecord(args.env) ?? {}).length;
    if (workspace) values.push(t('workflow.call.workspace', 'workspace {workspace}', { workspace }));
    if (job) values.push(t('workflow.result.job', 'job {job}', { job }));
    if (runner) values.push(t('workflow.call.runner', 'runner {runner}', { runner }));
    if (readBoolean(args, 'dryRun')) values.push(t('workflow.call.dryRun', 'dry run'));
    if (readString(args, 'prompt')) values.push(t('workflow.call.withPrompt', 'with prompt'));
    if (inputCount > 0)
      values.push(
        inputCount === 1
          ? t('workflow.child.input.one', '{count} input', { count: inputCount })
          : t('workflow.child.input.many', '{count} inputs', { count: inputCount }),
      );
    if (environmentCount > 0) values.push(t('workflow.call.envCount', '{count} env', { count: environmentCount }));
  } else if (toolName === 'scaffold_workflow') {
    if (readBoolean(args, 'force')) values.push(t('workflow.call.overwriteAllowed', 'overwrite allowed'));
  } else {
    if (readString(args, 'expectedRunId')) values.push(t('workflow.call.generationChecked', 'generation checked'));
    if (readString(args, 'reason')) values.push(t('workflow.call.withReason', 'with reason'));
    if (readBoolean(args, 'dryRun')) values.push(t('workflow.call.dryRun', 'dry run'));
    if (readString(args, 'job')) values.push(t('workflow.call.jobOverride', 'job override'));
    if (readString(args, 'runner')) values.push(t('workflow.call.runnerOverride', 'runner override'));
  }

  return values;
}

/** The header beside the tool name: action, target, and the call's flags. */
export function workflowCallSummary(
  t: typeof Translate,
  toolName: WorkflowToolName,
  args: JsonRecord,
): WorkflowCallSummary {
  const target = toolTarget(toolName, args);
  return {
    action: callActionLabel(t, toolAction(toolName, args)),
    ...(target === undefined ? {} : { target }),
    metadata: callMetadata(t, toolName, args),
  };
}

function parseCatalog(payload: JsonRecord | undefined): WorkflowCatalog | undefined {
  if (!Array.isArray(payload?.workflows)) return undefined;

  const workflows = payload.workflows.flatMap((value) => {
    const record = asRecord(value);
    const path = readString(record, 'path');
    if (!record || !path) return [];
    return [
      {
        description: readString(record, 'description') ?? '',
        name: readString(record, 'name') ?? '',
        path,
        tags: readStringArray(record, 'tags'),
      },
    ];
  });
  const tags = Array.isArray(payload.tags)
    ? payload.tags.flatMap((value) => {
        const record = asRecord(value);
        const tag = readString(record, 'tag');
        const count = readNumber(record, 'count');
        return tag && count !== undefined ? [{ count, tag }] : [];
      })
    : [];

  const directory = readString(payload, 'directory');
  return {
    ...(directory === undefined ? {} : { directory }),
    page: readNumber(payload, 'page') ?? 1,
    pageSize: readNumber(payload, 'pageSize') ?? workflows.length,
    tags,
    total: readNumber(payload, 'total') ?? workflows.length,
    totalPages: readNumber(payload, 'totalPages') ?? (workflows.length > 0 ? 1 : 0),
    workflows,
  };
}

function catalogItemLines(t: typeof Translate, item: WorkflowCatalogItem, expanded: boolean): ToolLine[] {
  const name = item.name || workflowNameFromPath(item.path);
  const lines = [line(`› ${name} · ${item.path}`, 'text')];
  if (!expanded) return lines;
  if (item.description) lines.push(line(item.description, 'muted', { indent: true }));
  if (item.tags.length > 0)
    lines.push(
      line(t('workflow.catalog.tags', 'tags {tags}', { tags: item.tags.join(', ') }), 'dim', { indent: true }),
    );
  return lines;
}

function catalogLines(
  t: typeof Translate,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] | undefined {
  const catalog = parseCatalog(firstPayload(result));
  if (!catalog) return undefined;

  const glyph = catalog.total > 0 ? '✓' : '○';
  const vars = { glyph, count: catalog.total, page: catalog.page, pages: catalog.totalPages };
  const summary = line(
    catalog.total === 1
      ? t('workflow.catalog.summary.one', '{glyph} {count} workflow · page {page}/{pages}', vars)
      : t('workflow.catalog.summary.many', '{glyph} {count} workflows · page {page}/{pages}', vars),
    'hi',
    { bold: true },
  );
  const shown = options.expanded ? catalog.workflows : catalog.workflows.slice(0, COLLAPSED_CATALOG_ROWS);
  const lines = [summary, ...shown.flatMap((item) => catalogItemLines(t, item, options.expanded))];
  const hidden = catalog.workflows.length - shown.length;
  if (hidden > 0) lines.push(hiddenLine(t, hidden));

  if (options.expanded) {
    if (catalog.tags.length > 0) {
      const tags = catalog.tags.map(({ count, tag }) => `${tag} (${count})`).join(', ');
      lines.push(line(t('workflow.catalog.availableTags', 'available tags {tags}', { tags }), 'text'));
    }
    if (catalog.directory)
      lines.push(
        line(t('workflow.catalog.directory', 'directory {directory}', { directory: catalog.directory }), 'text'),
      );
    lines.push(line(t('workflow.catalog.pageSize', 'page size {count}', { count: catalog.pageSize }), 'text'));
  }
  return lines;
}

function readWorkflowState(t: typeof Translate, record: JsonRecord): WorkflowState {
  const stage = readString(record, 'effectiveStage') ?? readString(record, 'stage') ?? 'unknown';
  const outcome = readString(record, 'effectiveOutcome') ?? readString(record, 'outcome');
  const executionState = readString(record, 'executionState');

  if (outcome === 'interrupted')
    return { tone: 'warning', glyph: '!', label: t('workflow.result.interrupted', 'interrupted') };
  if (stage === 'error' || outcome === 'failed')
    return { tone: 'error', glyph: '✗', label: t('workflow.result.failed', 'failed') };
  if (stage === 'completed' && outcome === 'skipped')
    return { tone: 'muted', glyph: '○', label: t('workflow.launch.skipped', 'skipped') };
  if (stage === 'completed')
    return { tone: 'success', glyph: '✓', label: t('workflow.child.state.completed', 'completed') };
  if (executionState === 'paused') return { tone: 'warning', glyph: 'Ⅱ', label: t('workflow.status.paused', 'paused') };
  if (executionState === 'pause_requested')
    return { tone: 'warning', glyph: '◐', label: t('workflow.status.pauseRequested', 'pause requested') };
  if (executionState === 'resume_requested')
    return { tone: 'warning', glyph: '◐', label: t('workflow.status.resumeRequested', 'resume requested') };
  if (stage === 'running') return { tone: 'accent', glyph: '◐', label: t('workflow.child.state.running', 'running') };
  return { tone: 'muted', glyph: '○', label: stage === 'unknown' ? t('workflow.status.unknown', 'unknown') : stage };
}

function currentActivity(t: typeof Translate, record: JsonRecord): ToolLine | undefined {
  const position = asRecord(record.position);
  const cursor = asRecord(record.executionCursor);
  const job = readString(position, 'job') ?? readString(cursor, 'job') ?? readString(record, 'job');
  const step = readString(position, 'step') ?? readString(cursor, 'stepName');
  const phase = readString(cursor, 'phase');
  if (!job && !step && !phase) return undefined;
  const context = job ?? phase ?? t('workflow.launch.fallbackName', 'workflow');
  return line(`[${context}] ${step ?? phase ?? t('workflow.status.currentJob', 'current job')}`, 'text', {
    indent: true,
  });
}

function launcherLabel(record: JsonRecord): string | undefined {
  const launcher = asRecord(record.launcher);
  const type = readString(launcher, 'type');
  if (!type) return undefined;
  const identity = readString(launcher, 'sessionName') ?? readString(launcher, 'workspaceId');
  return identity ? `${type} ${identity}` : type;
}

function workflowRecordLines(t: typeof Translate, record: JsonRecord, expanded: boolean): ToolLine[] | undefined {
  const runKey = readString(record, 'runKey');
  const stage = readString(record, 'stage');
  if (!runKey || !stage) return undefined;

  const state = readWorkflowState(t, record);
  const displayName = readString(record, 'displayName') ?? runKey;
  const workspace = readString(record, 'workspace') ?? t('workflow.status.unknown', 'unknown');
  const lines = [
    line(
      t('workflow.status.retrieved', 'Status retrieved · {name} · workflow: {status}', {
        name: displayName,
        status: state.label,
      }),
      state.tone,
      { bold: true },
    ),
  ];
  const activity = currentActivity(t, record);
  if (activity) lines.push(activity);

  const failure = readString(record, 'errorMessage') ?? readString(record, 'failureReason');
  if (failure) lines.push(line(t('workflow.status.error', 'error {reason}', { reason: failure }), 'error'));
  const staleReason = readString(record, 'staleReason');
  if (staleReason) lines.push(line(t('workflow.status.stale', 'stale {reason}', { reason: staleReason }), 'warning'));

  const startedAt = readString(record, 'startedAt');
  const exitCode = readNumber(record, 'exitCode');
  const runner = readString(record, 'runner');
  const conciseMetadata = [
    runner ? t('workflow.call.runner', 'runner {runner}', { runner }) : undefined,
    readBoolean(record, 'dryRun') ? t('workflow.call.dryRun', 'dry run') : undefined,
    exitCode !== undefined ? t('workflow.status.exit', 'exit {code}', { code: exitCode }) : undefined,
    startedAt ? t('workflow.status.startedAt', 'started {time}', { time: statusTimestamp(startedAt) }) : undefined,
  ].filter((value): value is string => !!value);
  if (conciseMetadata.length > 0) lines.push(line(conciseMetadata.join(' · '), 'dim'));

  if (!expanded) return lines;

  const finishedAt = readString(record, 'finishedAt');
  const repairId = readString(record, 'activeRepairId');
  const detailedValues: Array<[string, string | undefined]> = [
    [t('workflow.status.workspaceLabel', 'workspace'), workspace],
    [t('workflow.status.runKeyLabel', 'runKey'), runKey],
    [t('workflow.launch.fallbackName', 'workflow'), readString(record, 'workflowPath')],
    [t('workflow.status.workflowId', 'workflow id'), readString(record, 'workflowId')],
    [t('workflow.status.runId', 'run id'), readString(record, 'runId')],
    [t('workflow.status.launcher', 'launcher'), launcherLabel(record)],
    [t('workflow.status.job', 'job'), readString(record, 'job')],
    [t('workflow.status.outcome', 'outcome'), readString(record, 'effectiveOutcome') ?? readString(record, 'outcome')],
    [t('workflow.status.finished', 'finished'), finishedAt ? statusTimestamp(finishedAt) : undefined],
    ['pid', readNumber(record, 'pid')?.toString()],
    [t('workflow.status.repair', 'repair'), repairId ? `#${repairId}` : undefined],
    [
      t('workflow.status.worktree', 'worktree'),
      readString(record, 'worktreeBranch') ?? readString(record, 'worktreePath'),
    ],
  ];
  for (const [label, value] of detailedValues) {
    if (value) lines.push(labelValue(label, value));
  }
  const jobs = record.jobs;
  if (Array.isArray(jobs)) {
    for (const value of jobs) {
      const job = asRecord(value);
      const name = readString(job, 'name');
      const status = readString(job, 'status');
      if (!name || !status) continue;
      lines.push(line(t('workflow.status.jobLine', 'job {name} · {status}', { name, status }), 'text'));
      if (!Array.isArray(job?.steps)) continue;
      for (const value of job.steps) {
        const step = asRecord(value);
        const stepName = readString(step, 'name');
        const stepStatus = readString(step, 'status');
        if (stepName && stepStatus)
          lines.push(
            line(
              t('workflow.status.stepLine', 'step {name} · {status}', { name: stepName, status: stepStatus }),
              'text',
              { indent: true },
            ),
          );
      }
    }
  }
  return lines;
}

function statusLines(
  t: typeof Translate,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] | undefined {
  const payload = firstPayload(result);
  if (!payload) return undefined;
  return workflowRecordLines(t, payload, options.expanded);
}

function nestedRequestedAt(payload: JsonRecord | undefined): string | undefined {
  return readString(asRecord(payload?.request), 'requestedAt') ?? readString(payload, 'requestedAt');
}

function controlLines(
  t: typeof Translate,
  action: 'pause' | 'resume' | 'stop' | 'steer',
  args: JsonRecord,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] {
  const payload = firstPayload(result);
  const runKey = targetScope(args) ?? readString(payload, 'runKey');
  const payloadWorkspace = readString(payload, 'workspace');
  const fallback = t('workflow.launch.fallbackName', 'workflow');
  const scope =
    payloadWorkspace && !runKey?.includes('/') ? `${payloadWorkspace}/${runKey ?? fallback}` : (runKey ?? fallback);
  if (action === 'steer') {
    const step = readString(payload, 'step') ?? readString(args, 'step');
    const target = step ? `${scope} · ${step}` : scope;
    const lines = [
      line(t('workflow.control.steered', '✓ steer delivered · {target}', { target }), 'success', { bold: true }),
    ];
    if (options.expanded) {
      const message = readString(args, 'message');
      if (message) lines.push(line(message, 'dim'));
    }
    return lines;
  }
  const lines = [
    line(
      t('workflow.control.requested', '◐ {action} requested · {scope}', { action: callActionLabel(t, action), scope }),
      'warning',
      { bold: true },
    ),
  ];
  const requestedAt = nestedRequestedAt(payload);
  if (requestedAt)
    lines.push(
      line(t('workflow.control.requestedAt', 'requested {time}', { time: statusTimestamp(requestedAt) }), 'text'),
    );
  if (options.expanded)
    lines.push(line(t('workflow.control.verify', 'verify the transition with workflow_run status'), 'dim'));
  return lines;
}

function matchLine(text: string, pattern: RegExp): string | undefined {
  return text.match(pattern)?.[1]?.trim();
}

function launchSummary(
  t: typeof Translate,
  text: string,
  args: JsonRecord,
): { name: string; scope: string; state: WorkflowState } {
  const startedName = matchLine(text, /^Started (.+) in workspace .+\.$/mu);
  const workspace = matchLine(text, /^Started .+ in workspace (.+)\.$/mu) ?? readString(args, 'workspace');
  const runKey = matchLine(text, /^Run key:\s*(.+)$/mu);
  const path = readString(args, 'workflowPath');
  const name = startedName ?? (path ? workflowNameFromPath(path) : t('workflow.launch.fallbackName', 'workflow'));
  const scope = runKey
    ? workspace
      ? `${workspace}/${runKey}`
      : runKey
    : (workspace ?? path ?? t('workflow.launch.fallbackName', 'workflow'));

  if (/Workflow completed successfully/iu.test(text)) {
    return {
      name,
      scope,
      state: { tone: 'success', glyph: '✓', label: t('workflow.child.state.completed', 'completed') },
    };
  }
  if (/Workflow skipped/iu.test(text)) {
    return { name, scope, state: { tone: 'muted', glyph: '○', label: t('workflow.launch.skipped', 'skipped') } };
  }
  if (/no run was registered/iu.test(text)) {
    return {
      name,
      scope,
      state: { tone: 'warning', glyph: '◐', label: t('workflow.launch.runKeyPending', 'starting · run key pending') },
    };
  }
  return {
    name,
    scope,
    state: {
      tone: 'accent',
      glyph: '◐',
      label: runKey ? t('workflow.launch.started', 'started') : t('workflow.launch.accepted', 'launch accepted'),
    },
  };
}

function launchLines(
  t: typeof Translate,
  args: JsonRecord,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] {
  const summary = launchSummary(t, textBlocks(result).join('\n'), args);
  const lines = [
    line(`${summary.state.glyph} ${summary.name} · ${summary.scope} · ${summary.state.label}`, summary.state.tone, {
      bold: true,
    }),
  ];
  const job = readString(args, 'job');
  const runner = readString(args, 'runner');
  const metadata = [
    job ? t('workflow.result.job', 'job {job}', { job }) : undefined,
    runner ? t('workflow.call.runner', 'runner {runner}', { runner }) : undefined,
    readBoolean(args, 'dryRun') ? t('workflow.call.dryRun', 'dry run') : undefined,
  ].filter((value): value is string => !!value);
  if (metadata.length > 0) lines.push(line(metadata.join(' · '), 'dim'));
  if (options.expanded) {
    const details = detailLines(result).filter((entry) => !entry.startsWith('Next steps for the agent:'));
    lines.push(...details.map((entry) => line(entry, 'text')));
  }
  return lines;
}

function splitEvidence(text: string): EvidenceSection[] {
  const sections: EvidenceSection[] = [];
  let current: EvidenceSection | undefined;
  for (const entry of text.split('\n')) {
    const match = entry.match(/^--- (.+) ---$/u);
    if (match?.[1]) {
      current = { body: [], name: match[1] };
      sections.push(current);
      continue;
    }
    current?.body.push(entry);
  }
  return sections;
}

function recoveryEvidenceLines(
  t: typeof Translate,
  args: JsonRecord,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] {
  const sections = splitEvidence(textBlocks(result).join('\n'));
  const runSection = sections.find((section) => section.name === 'run.json');
  const record = parseJsonRecord(runSection?.body.join('\n'));
  const recordLines = record ? workflowRecordLines(t, record, options.expanded) : undefined;
  const evidenceSections = sections.filter((section) => section.name !== 'run.json');
  const scope = targetScope(args) ?? t('workflow.launch.fallbackName', 'workflow');
  const lines = recordLines ?? [
    line(t('workflow.control.evidence', '✓ recovery evidence · {scope}', { scope }), 'success', { bold: true }),
  ];
  const names = evidenceSections.map((section) => section.name);
  lines.push(
    names.length > 0
      ? line(t('workflow.control.evidenceFiles', 'evidence {files}', { files: names.join(', ') }), 'text')
      : line(t('workflow.control.noEvidenceFiles', 'no durable evidence files recorded'), 'muted'),
  );
  if (options.expanded) {
    for (const section of evidenceSections) {
      lines.push(line(section.name, 'hi', { bold: true }));
      lines.push(...section.body.filter((entry) => entry.length > 0).map((entry) => line(entry, 'text')));
    }
  }
  return lines;
}

function simpleActionLines(
  t: typeof Translate,
  action: 'follow' | 'open' | 'recover' | 'tail',
  args: JsonRecord,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] {
  const scope = targetScope(args) ?? t('workflow.launch.fallbackName', 'workflow');
  const label = {
    follow: t('workflow.control.following', 'following output'),
    open: t('workflow.control.opened', 'launcher opened'),
    recover: readBoolean(args, 'dryRun')
      ? t('workflow.control.dryRunFinished', 'recovery dry run finished')
      : t('workflow.control.recoveryAccepted', 'recovery accepted'),
    tail: t('workflow.control.tailChecked', 'launcher output checked'),
  }[action];
  const lines = [
    line(`${action === 'recover' ? '◐' : '✓'} ${label} · ${scope}`, action === 'recover' ? 'accent' : 'success', {
      bold: true,
    }),
  ];
  const details = detailLines(result);
  if (action === 'tail') {
    const workflowLine = details.find((entry) => entry.startsWith('Workflow:'));
    const stageLine = details.find((entry) => entry.startsWith('Stage:'));
    if (workflowLine) lines.push(line(workflowLine, 'text'));
    if (stageLine) lines.push(line(stageLine, 'text'));
  }
  if (options.expanded) lines.push(...details.map((entry) => line(entry, 'text')));
  return lines;
}

function failureLines(
  t: typeof Translate,
  toolName: WorkflowToolName,
  args: JsonRecord,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] {
  const action = toolAction(toolName, args);
  const target = toolTarget(toolName, args);
  const details = detailLines(result);
  const shown = options.expanded ? details : details.slice(0, COLLAPSED_DETAIL_LINES);
  const label =
    toolName === 'workflow_run' && action === 'status'
      ? t('workflow.result.statusLookupFailed', 'Status lookup failed')
      : t('workflow.result.actionFailed', '{action} failed', { action: callActionLabel(t, action) });
  const lines = [
    line(`✗ ${label}${target ? ` · ${target}` : ''}`, 'error', { bold: true }),
    ...(shown.length > 0
      ? shown.map((entry) => line(entry, 'text'))
      : [line(t('workflow.result.unknownError', 'Unknown workflow error'), 'error')]),
  ];
  const hidden = details.length - shown.length;
  if (hidden > 0) lines.push(hiddenLine(t, hidden));
  return lines;
}

function partialLines(
  t: typeof Translate,
  toolName: WorkflowToolName,
  args: JsonRecord,
  result: ToolResultView | null,
): ToolLine[] {
  const details = detailLines(result);
  const shown = details.slice(-PARTIAL_DETAIL_LINES);
  const action = toolAction(toolName, args);
  const target = toolTarget(toolName, args);
  const hidden = details.length - shown.length;
  const lines = [line(`◐ ${callActionLabel(t, action)}${target ? ` · ${target}` : ''}`, 'accent', { bold: true })];
  if (hidden > 0) lines.push(line(t('workflow.result.earlier', '… {count} earlier', { count: hidden }), 'dim'));
  lines.push(...shown.map((entry) => line(entry, 'text')));
  return lines;
}

function fallbackLines(t: typeof Translate, result: ToolResultView | null, options: WorkflowRenderOptions): ToolLine[] {
  const details = detailLines(result);
  if (details.length === 0) return [line(t('workflow.result.noOutput', 'No workflow output.'), 'muted')];
  const shown = options.expanded ? details : details.slice(0, COLLAPSED_DETAIL_LINES);
  const lines = shown.map((entry) => line(entry, 'text'));
  const hidden = details.length - shown.length;
  if (hidden > 0) lines.push(hiddenLine(t, hidden));
  return lines;
}

/** The body of a workflow tool card, chosen by tool, action, and result shape. */
export function workflowResultLines(
  t: typeof Translate,
  toolName: WorkflowToolName,
  args: JsonRecord,
  result: ToolResultView | null,
  options: WorkflowRenderOptions,
): ToolLine[] {
  if (options.isPartial) return partialLines(t, toolName, args, result);
  if (options.isError) return failureLines(t, toolName, args, result, options);

  if (toolName === 'list_workflows') return catalogLines(t, result, options) ?? fallbackLines(t, result, options);
  if (toolName === 'launch_workflow') return launchLines(t, args, result, options);

  const action = readString(args, 'action');
  if (action === 'status') return statusLines(t, result, options) ?? fallbackLines(t, result, options);
  if (action === 'pause' || action === 'resume' || action === 'stop' || action === 'steer')
    return controlLines(t, action, args, result, options);
  if (action === 'recovery-evidence') return recoveryEvidenceLines(t, args, result, options);
  if (action === 'follow' || action === 'open' || action === 'recover' || action === 'tail') {
    return simpleActionLines(t, action, args, result, options);
  }
  return fallbackLines(t, result, options);
}

/**
 * The reason a failed call gives, for a card that shows only the reason: the
 * `{ error }` payload the runtime answers a failed operation with, or the plain
 * text a launch failure carries.
 */
export function workflowFailureReason(t: typeof Translate, result: ToolResultView | null, output = ''): string {
  const text = (textBlocks(result).join('\n') || output).trim();
  const error = readString(parseJsonRecord(text), 'error');
  if (error) return error;
  return text || t('workflow.result.unknownError', 'Unknown workflow error');
}

/** One labelled figure of a structured result. */
export interface WorkflowFact {
  label: string;
  value: string;
}

/** One row of a compact list: a title, a quiet detail, and an optional status chip. */
export interface WorkflowRow {
  key: string;
  title: string;
  detail?: string;
  chip?: { label: string; tone: 'blue' | 'green' | 'yellow' | 'red' | 'neutral' };
}

/**
 * A JSON result the toned lines have no dedicated shape for, laid out instead
 * of printed: the failed-run summaries `workflow_tools list-failed` answers
 * with, or any other record as its scalar figures and list counts.
 */
export interface WorkflowStructuredView {
  headline: string;
  facts: WorkflowFact[];
  rows: WorkflowRow[];
  note?: string;
}

function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Plain text is not a structured result; the lines draw it.
    return undefined;
  }
}

function failedRunsView(t: typeof Translate, payload: unknown): WorkflowStructuredView | undefined {
  if (!Array.isArray(payload)) return undefined;
  const rows = payload.flatMap((value): WorkflowRow[] => {
    const record = asRecord(value);
    const runKey = readString(record, 'runKey');
    if (!runKey) return [];
    const workspace = readString(record, 'workspace');
    const failedJob = readString(record, 'failedJob');
    const updatedAt = readString(record, 'updatedAt');
    const outcome = readString(record, 'outcome') ?? 'failed';
    const detail = [
      workspace ? `${workspace}/${runKey}` : runKey,
      failedJob ? t('workflow.result.job', 'job {job}', { job: failedJob }) : undefined,
      updatedAt ? statusTimestamp(updatedAt) : undefined,
    ].filter((entry): entry is string => !!entry);
    return [
      {
        key: `${workspace ?? ''}/${runKey}`,
        title: readString(record, 'displayName') ?? runKey,
        detail: detail.join(' · '),
        chip: {
          label:
            outcome === 'interrupted'
              ? t('workflow.result.interrupted', 'interrupted')
              : outcome === 'failed'
                ? t('workflow.result.failed', 'failed')
                : outcome,
          tone: outcome === 'interrupted' ? 'yellow' : 'red',
        },
      },
    ];
  });
  if (rows.length !== payload.length) return undefined;
  return {
    headline:
      rows.length === 0
        ? t('workflow.result.noFailedRuns', 'No failed runs')
        : rows.length === 1
          ? t('workflow.result.failedRuns.one', '{count} failed run', { count: rows.length })
          : t('workflow.result.failedRuns.many', '{count} failed runs', { count: rows.length }),
    facts: [],
    rows,
    ...(rows.length > 0 ? { note: t('workflow.result.recoveryAdvice', 'Read recovery-evidence before recover.') } : {}),
  };
}

function scalarText(t: typeof Translate, value: unknown): string | undefined {
  if (typeof value === 'string') return inlineText(value) || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? t('workflow.result.yes', 'yes') : t('workflow.result.no', 'no');
  return undefined;
}

/** Any JSON result as its scalar figures and list counts, or a list of rows for an array. */
export function workflowGenericView(t: typeof Translate, payload: unknown): WorkflowStructuredView {
  if (Array.isArray(payload)) {
    const rows = payload.map((value, index): WorkflowRow => {
      const record = asRecord(value);
      const scalars = Object.values(record ?? {}).flatMap((entry) => scalarText(t, entry) ?? []);
      const title =
        scalarText(t, value) ?? scalars[0] ?? t('workflow.result.itemIndex', 'item {index}', { index: index + 1 });
      const rest = scalars.slice(1).join(' · ');
      return { key: String(index), title, ...(rest ? { detail: rest } : {}) };
    });
    return { headline: itemCount(t, rows.length), facts: [], rows };
  }
  const record = asRecord(payload) ?? {};
  const facts = Object.entries(record).flatMap(([label, value]): WorkflowFact[] => {
    const scalar = scalarText(t, value);
    if (scalar !== undefined) return [{ label, value: scalar }];
    if (Array.isArray(value)) return [{ label, value: itemCount(t, value.length) }];
    const nested = asRecord(value);
    if (nested) {
      const count = Object.keys(nested).length;
      return [
        {
          label,
          value:
            count === 1
              ? t('workflow.result.fields.one', '{count} field', { count })
              : t('workflow.result.fields.many', '{count} fields', { count }),
        },
      ];
    }
    return [];
  });
  return {
    headline:
      facts.length === 0 ? t('workflow.result.noDetails', 'No details returned') : t('workflow.result.title', 'Result'),
    facts,
    rows: [],
  };
}

function itemCount(t: typeof Translate, count: number): string {
  return count === 1
    ? t('workflow.result.items.one', '{count} item', { count })
    : t('workflow.result.items.many', '{count} items', { count });
}
/**
 * The laid-out form of a JSON result the toned lines would otherwise print
 * as raw text, or undefined when the lines already parse it (the catalog, a
 * run record, a control request) or the result is plain text.
 */
export function workflowStructuredView(
  t: typeof Translate,
  toolName: WorkflowToolName,
  args: JsonRecord,
  result: ToolResultView | null,
): WorkflowStructuredView | undefined {
  const text = textBlocks(result).join('\n').trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return undefined;
  const payload = parseJsonValue(text);
  if (payload === undefined) return undefined;
  const action = readString(args, 'action');
  if (toolName === 'workflow_tools' && action === 'list-failed')
    return failedRunsView(t, payload) ?? workflowGenericView(t, payload);
  const record = asRecord(payload);
  if (toolName === 'list_workflows' && parseCatalog(record)) return undefined;
  if (toolName === 'launch_workflow') return undefined;
  if (action === 'status' && readString(record, 'runKey') && readString(record, 'stage')) return undefined;
  if (action === 'pause' || action === 'resume' || action === 'stop' || action === 'steer') return undefined;
  return workflowGenericView(t, payload);
}

/** A launched workflow is the one workflow call that reads as news; lookups and run controls stay compact. */
export function workflowActivity(
  t: typeof Translate,
  {
    toolName,
    args,
    result,
    running,
    isError,
  }: Pick<ToolMessageRenderProps, 'toolName' | 'args' | 'result' | 'running' | 'isError'>,
): string[] {
  if (isError || toolName !== 'launch_workflow') return [];
  const summary = launchSummary(t, textBlocks(result).join('\n'), args);
  return [
    running
      ? t('workflow.launch.activityRunning', 'Launching workflow {name}', { name: summary.name })
      : t('workflow.launch.activitySettled', 'Workflow {name}: {status}', {
          name: summary.name,
          status: summary.state.label,
        }),
  ];
}
