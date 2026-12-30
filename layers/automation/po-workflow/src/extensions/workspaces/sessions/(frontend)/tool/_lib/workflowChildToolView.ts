import type { ToolResultView } from '@agimon-ai/po-core/web';

import { formatToolTimestamp, type WorkflowFact, type WorkflowRow, workflowGenericView } from './workflowToolRender';

/**
 * The view model of the workflow child tools, the lead's spawnChild,
 * childStatus and children and the child's reportCriteria and
 * reviewArtifacts, registered under the names in
 * src/services/workflowNamespace (CHILD_TOOL_NAMES). The runtime picks which
 * of them a session gets by its role, so the renderers claim them by name
 * through `matches`. Results arrive as JSON text; they are parsed and
 * validated here into figures, chips, and compact lists, and only text that
 * does not parse falls back to plain lines. As the namespace's call cards do,
 * the view leaves out the assignment prompt, input values, criteria
 * feedback, and reviewed artifact bodies.
 */

export const WORKFLOW_CHILD_TOOL_NAMES = [
  'workflow_spawn_child',
  'workflow_child_status',
  'workflow_children',
  'workflow_report_criteria',
  'workflow_review_artifacts',
] as const;

export type WorkflowChildToolName = (typeof WORKFLOW_CHILD_TOOL_NAMES)[number];

export type WorkflowChipTone = NonNullable<WorkflowRow['chip']>['tone'];

export interface WorkflowChildChip {
  label: string;
  tone: WorkflowChipTone;
}

export interface WorkflowChildSection {
  title: string;
  rows: WorkflowRow[];
}

/** A parsed child-tool result: one key figure, its facts, compact lists, and a quiet note. */
export interface WorkflowChildView {
  headline: string;
  chip?: WorkflowChildChip;
  facts: WorkflowFact[];
  sections: WorkflowChildSection[];
  /** A failure the result itself reports, such as a child that ended failed. */
  error?: string;
  note?: string;
  /** Plain text that did not parse, shown as it came. */
  text?: string[];
}

/** The header beside the tool name: the one piece that stays whole and the detail that may truncate. */
export interface WorkflowChildSummary {
  primary?: string;
  detail: string[];
}

type JsonRecord = Record<string, unknown>;

export type WorkflowTranslate = (
  key: string,
  english: string,
  vars?: Readonly<Record<string, string | number>>,
) => string;

export function matchesWorkflowChildTool(toolName: string): boolean {
  return (WORKFLOW_CHILD_TOOL_NAMES as readonly string[]).includes(toolName);
}

function asRecord(value: unknown): JsonRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as JsonRecord;
}

function readString(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value !== 'string') return undefined;
  return value.replace(/\s+/gu, ' ').trim() || undefined;
}

function readNumber(record: JsonRecord | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function timestamp(value: string): string {
  return formatToolTimestamp(value);
}

/** Human-readable card title for workflow child tools, replacing raw clipped snake_case IDs. */
export function workflowChildToolTitle(t: WorkflowTranslate, toolName: string): string {
  if (toolName === 'workflow_spawn_child') return t('workflow.child.title.spawn', 'Spawn child');
  if (toolName === 'workflow_child_status') return t('workflow.child.title.status', 'Child status');
  if (toolName === 'workflow_children') return t('workflow.child.title.children', 'Child jobs');
  if (toolName === 'workflow_report_criteria') return t('workflow.child.title.report', 'Report criteria');
  if (toolName === 'workflow_review_artifacts') return t('workflow.child.title.review', 'Review artifacts');
  return toolName;
}

function resultText(result: ToolResultView | null): string {
  if (!result) return '';
  return result.content
    .flatMap((item) => {
      const record = asRecord(item);
      return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
    })
    .join('\n')
    .trim();
}

type Parsed = { ok: true; value: unknown } | { ok: false };

function parseResult(result: ToolResultView | null): Parsed {
  const text = resultText(result);
  if (text) {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      // Not JSON: the caller shows the text as it came.
      return { ok: false };
    }
  }
  return result && result.details !== undefined ? { ok: true, value: result.details } : { ok: false };
}

function criteriaResults(args: JsonRecord): Array<{ key: string; status: string }> {
  const results = asRecord(args.results);
  if (!results) return [];
  return Object.entries(results).flatMap(([key, value]) => {
    const status = readString(asRecord(value), 'status');
    return status ? [{ key, status }] : [];
  });
}

export function workflowChildSummary(t: WorkflowTranslate, toolName: string, args: JsonRecord): WorkflowChildSummary {
  if (toolName === 'workflow_spawn_child') {
    const inputs = Object.keys(asRecord(args.inputs) ?? {}).length;
    const job = readString(args, 'job');
    return {
      ...(job === undefined ? {} : { primary: job }),
      detail:
        inputs > 0
          ? [
              inputs === 1
                ? t('workflow.child.input.one', '{count} input', { count: inputs })
                : t('workflow.child.input.many', '{count} inputs', { count: inputs }),
            ]
          : [],
    };
  }
  if (toolName === 'workflow_child_status') {
    const id = readString(args, 'invocationId');
    return { ...(id === undefined ? {} : { primary: id }), detail: [] };
  }
  if (toolName === 'workflow_report_criteria') {
    const results = criteriaResults(args);
    if (results.length === 0) return { detail: [] };
    const notMet = results.filter((entry) => entry.status === 'not-met').length;
    return {
      primary:
        results.length === 1
          ? t('workflow.child.criterion.one', '{count} criterion', { count: results.length })
          : t('workflow.child.criterion.many', '{count} criteria', { count: results.length }),
      detail: notMet > 0 ? [t('workflow.child.notMetCount', '{count} not met', { count: notMet })] : [],
    };
  }
  return { detail: [] };
}

/** What the card says while the call runs. */
export function workflowChildRunningLabel(t: WorkflowTranslate, toolName: string): string {
  if (toolName === 'workflow_spawn_child') return t('workflow.child.starting', 'Starting the child');
  if (toolName === 'workflow_child_status') return t('workflow.child.readingChild', 'Reading the child');
  if (toolName === 'workflow_children') return t('workflow.child.readingChildren', 'Reading the children');
  if (toolName === 'workflow_report_criteria') return t('workflow.child.reporting', 'Reporting criteria');
  if (toolName === 'workflow_review_artifacts') return t('workflow.child.readingArtifacts', 'Reading the artifacts');
  return t('workflow.child.running', 'Running');
}

const INVOCATION_CHIPS: Readonly<Record<string, WorkflowChildChip>> = {
  running: { label: 'running', tone: 'blue' },
  completed: { label: 'completed', tone: 'green' },
  failed: { label: 'failed', tone: 'red' },
  interrupted: { label: 'interrupted', tone: 'yellow' },
};

const CRITERION_CHIPS: Readonly<Record<string, WorkflowChildChip>> = {
  checked: { label: 'checked', tone: 'green' },
  'not-met': { label: 'not met', tone: 'yellow' },
  unchecked: { label: 'unchecked', tone: 'neutral' },
};

function translatedChip(t: WorkflowTranslate, chip: WorkflowChildChip): WorkflowChildChip {
  switch (chip.label) {
    case 'running':
      return { ...chip, label: t('workflow.child.state.running', 'running') };
    case 'completed':
      return { ...chip, label: t('workflow.child.state.completed', 'completed') };
    case 'failed':
      return { ...chip, label: t('workflow.child.state.failed', 'failed') };
    case 'interrupted':
      return { ...chip, label: t('workflow.child.state.interrupted', 'interrupted') };
    case 'checked':
      return { ...chip, label: t('workflow.child.state.checked', 'checked') };
    case 'not met':
      return { ...chip, label: t('workflow.child.state.not-met', 'not met') };
    case 'unchecked':
      return { ...chip, label: t('workflow.child.state.unchecked', 'unchecked') };
    default:
      return chip;
  }
}

function invocationChip(t: WorkflowTranslate, state: string): WorkflowChildChip {
  return translatedChip(t, INVOCATION_CHIPS[state] ?? { label: state, tone: 'neutral' });
}

function invocationView(t: WorkflowTranslate, value: unknown): WorkflowChildView | undefined {
  const record = asRecord(value);
  const invocationId = readString(record, 'invocationId');
  const job = readString(record, 'job');
  const state = readString(record, 'state');
  if (!record || !invocationId || !job || !state) return undefined;
  const sessions = Array.isArray(record.sessionIds) ? record.sessionIds.filter((id) => typeof id === 'string') : [];
  const startedAt = readString(record, 'startedAt');
  const endedAt = readString(record, 'endedAt');
  const facts: WorkflowFact[] = [{ label: t('workflow.child.invocation', 'invocation'), value: invocationId }];
  if (startedAt) facts.push({ label: t('workflow.child.started', 'started'), value: timestamp(startedAt) });
  if (endedAt) facts.push({ label: t('workflow.child.ended', 'ended'), value: timestamp(endedAt) });
  if (sessions.length > 0)
    facts.push({ label: t('workflow.child.sessions', 'sessions'), value: String(sessions.length) });
  const error = readString(record, 'error');
  return {
    headline: job,
    chip: invocationChip(t, state),
    facts,
    sections: [],
    ...(error === undefined ? {} : { error }),
    ...(state === 'running'
      ? { note: t('workflow.child.checkBack', 'Check back with childStatus; a started child is not a finished one.') }
      : {}),
  };
}

function criterionRow(t: WorkflowTranslate, value: unknown): WorkflowRow | undefined {
  const record = asRecord(value);
  const key = readString(record, 'key');
  const status = readString(record, 'status');
  if (!key || !status) return undefined;
  const verifiedBy = readString(record, 'verifiedBy');
  return {
    key,
    title: key,
    ...(verifiedBy === undefined
      ? {}
      : { detail: t('workflow.child.verifiedBy', 'verified by {name}', { name: verifiedBy }) }),
    chip: translatedChip(t, CRITERION_CHIPS[status] ?? { label: status, tone: 'neutral' }),
  };
}

function invocationRow(t: WorkflowTranslate, value: unknown): WorkflowRow | undefined {
  const record = asRecord(value);
  const id = readString(record, 'invocationId');
  const job = readString(record, 'job');
  const state = readString(record, 'state');
  if (!id || !job || !state) return undefined;
  return { key: id, title: job, detail: id, chip: invocationChip(t, state) };
}

function childrenView(t: WorkflowTranslate, value: unknown): WorkflowChildView | undefined {
  const record = asRecord(value);
  const lead = readString(record, 'lead');
  if (!record || !lead || !Array.isArray(record.criteria) || !Array.isArray(record.invocations)) return undefined;
  let checked = 0;
  const criteria = record.criteria.flatMap((entry) => {
    const row = criterionRow(t, entry);
    if (!row) return [];
    if (readString(asRecord(entry), 'status') === 'checked') checked++;
    return [row];
  });
  const invocations = record.invocations.flatMap((entry) => invocationRow(t, entry) ?? []);
  const continuations = readNumber(record, 'continuations');
  const maxContinuations = readNumber(record, 'maxContinuations');
  const facts: WorkflowFact[] = [{ label: t('workflow.child.lead', 'lead'), value: lead }];
  if (continuations !== undefined && maxContinuations !== undefined) {
    facts.push({
      label: t('workflow.child.continuations', 'continuations'),
      value: `${continuations}/${maxContinuations}`,
    });
  }
  const sections: WorkflowChildSection[] = [];
  if (criteria.length > 0) sections.push({ title: t('workflow.child.criteria', 'Criteria'), rows: criteria });
  if (invocations.length > 0) sections.push({ title: t('workflow.child.children', 'Children'), rows: invocations });
  return {
    headline:
      criteria.length > 0
        ? criteria.length === 1
          ? t('workflow.child.checked.one', '{checked}/{count} criterion checked', { checked, count: criteria.length })
          : t('workflow.child.checked.many', '{checked}/{count} criteria checked', { checked, count: criteria.length })
        : invocations.length === 1
          ? t('workflow.child.children.one', '{count} child', { count: invocations.length })
          : t('workflow.child.children.many', '{count} children', { count: invocations.length }),
    facts,
    sections,
    ...(sections.length === 0 ? { note: t('workflow.child.emptyChildren', 'No children spawned yet.') } : {}),
  };
}

function reportView(t: WorkflowTranslate, args: JsonRecord): WorkflowChildView {
  const results = criteriaResults(args);
  const rows = results.map((entry): WorkflowRow => ({
    key: entry.key,
    title: entry.key,
    chip: translatedChip(t, CRITERION_CHIPS[entry.status] ?? { label: entry.status, tone: 'neutral' }),
  }));
  return {
    headline:
      rows.length === 1
        ? t('workflow.child.reported.one', '{count} criterion reported', { count: rows.length })
        : t('workflow.child.reported.many', '{count} criteria reported', { count: rows.length }),
    facts: [],
    sections: rows.length > 0 ? [{ title: t('workflow.child.criteria', 'Criteria'), rows }] : [],
    note: t('workflow.child.leadReads', 'The lead reads these on its next look at the children.'),
  };
}

function artifactsView(t: WorkflowTranslate, value: unknown): WorkflowChildView | undefined {
  const record = asRecord(value);
  const revision = readString(record, 'revision');
  const artifacts = asRecord(record?.artifacts);
  if (!revision || !artifacts) return undefined;
  const rows = Object.entries(artifacts).map(([name, body]): WorkflowRow => {
    const lines = typeof body === 'string' && body.length > 0 ? body.split('\n').length : 0;
    return {
      key: name,
      title: name,
      detail:
        lines === 1
          ? t('workflow.child.lines.one', '{count} line', { count: lines })
          : t('workflow.child.lines.many', '{count} lines', { count: lines }),
    };
  });
  return {
    headline:
      rows.length === 1
        ? t('workflow.child.artifacts.one', '{count} artifact', { count: rows.length })
        : t('workflow.child.artifacts.many', '{count} artifacts', { count: rows.length }),
    facts: [{ label: t('workflow.child.revision', 'revision'), value: revision }],
    sections: rows.length > 0 ? [{ title: t('workflow.child.artifacts', 'Artifacts'), rows }] : [],
    ...(rows.length === 0 ? { note: t('workflow.child.emptyArtifacts', 'No artifacts recorded for review.') } : {}),
  };
}

function textView(t: WorkflowTranslate, result: ToolResultView | null): WorkflowChildView {
  const lines = resultText(result)
    .split('\n')
    .map((entry) => entry.trimEnd())
    .filter((entry) => entry.length > 0);
  return {
    headline: '',
    facts: [],
    sections: [],
    text: lines.length > 0 ? lines : [t('workflow.child.emptyOutput', 'No output.')],
  };
}

/** The settled result of a child tool, parsed by tool; raw text only when it does not parse. */
export function workflowChildView(
  t: WorkflowTranslate,
  toolName: string,
  args: JsonRecord,
  result: ToolResultView | null,
): WorkflowChildView {
  if (toolName === 'workflow_report_criteria') return reportView(t, args);
  const parsed = parseResult(result);
  if (!parsed.ok) return textView(t, result);
  const view =
    toolName === 'workflow_spawn_child' || toolName === 'workflow_child_status'
      ? invocationView(t, parsed.value)
      : toolName === 'workflow_children'
        ? childrenView(t, parsed.value)
        : toolName === 'workflow_review_artifacts'
          ? artifactsView(t, parsed.value)
          : undefined;
  if (view) return view;
  // JSON of a shape this card does not know is still laid out, never printed.
  const generic = workflowGenericView(t, parsed.value);
  return {
    headline: generic.headline,
    facts: generic.facts,
    sections: generic.rows.length > 0 ? [{ title: t('workflow.child.items', 'Items'), rows: generic.rows }] : [],
  };
}
