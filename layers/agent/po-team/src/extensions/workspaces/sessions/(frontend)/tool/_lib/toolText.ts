import type { t as translate } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import type { AgentState } from '@agimon-ai/po-web-components';

import type { SubagentRun } from '../../../../../../types/webSubagents';
import { agentDisplay } from '../../_lib/format';

/**
 * Pure text shaping for the team tool cards, kept apart from React so the
 * unit suite covers it without a DOM. The shapes mirror what the TUI's
 * subagentToolRender shows; args and details are wire JSON narrowed here.
 */

/** The TUI collapses a result to this many lines until expanded. */
export const COLLAPSED_RESULT_LINES = 12;
const MESSAGE_PREVIEW_CHARS = 72;
const ELLIPSIS = '…';

type Args = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** The detail beside the subagent action, as the TUI's callDetails words it. */
export function subagentCallDetail(
  args: Args,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
): string {
  switch (args.action) {
    case 'agents':
      return asString(args.name);
    case 'run': {
      const requests = Array.isArray(args.requests) ? args.requests : [];
      const agents = requests.map((request) => (isRecord(request) ? asString(request.agent) : '')).filter(Boolean);
      const count =
        requests.length === 1
          ? t('team.count.agent', '{count} agent', { count: requests.length })
          : t('team.count.agents', '{count} agents', { count: requests.length });
      return agents.length > 0 ? `${count} · ${agents.join(', ')}` : count;
    }
    case 'status':
      return args.id ? t('team.tool.run', 'run') : t('team.tool.fleet', 'fleet');
    case 'steer':
    case 'stop':
      return asString(args.id);
    default:
      return '';
  }
}

/** Result text as lines, trailing blank lines dropped the way the TUI does. */
export function resultLines(output: string): string[] {
  const lines = output.split('\n');
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop();
  return lines.length === 1 && lines[0] === '' ? [] : lines;
}

export type ResultGlyph = 'running' | 'failed' | 'done' | 'more' | 'none';

export interface ShapedResult {
  lines: string[];
  glyph: ResultGlyph;
  /** Lines hidden by the collapse, for the "more" hint. */
  hidden: number;
}

/**
 * The subagent result body: a tail while running, then the head collapsed to
 * the TUI budget, with the closing glyph line the TUI appends.
 */
export function shapeResult(
  output: string,
  options: { expanded: boolean; isPartial: boolean; isError: boolean },
): ShapedResult {
  const all = resultLines(output);
  if (options.isPartial) {
    return { lines: all.slice(-COLLAPSED_RESULT_LINES), glyph: 'running', hidden: 0 };
  }
  const lines = options.expanded ? all : all.slice(0, COLLAPSED_RESULT_LINES);
  const hidden = all.length - lines.length;
  if (options.isError) return { lines, glyph: 'failed', hidden };
  if (hidden > 0) return { lines, glyph: 'more', hidden };
  if (lines.length === 0) return { lines, glyph: 'done', hidden: 0 };
  return { lines, glyph: 'none', hidden: 0 };
}

function preview(message: string): string {
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat.length > MESSAGE_PREVIEW_CHARS ? `${flat.slice(0, MESSAGE_PREVIEW_CHARS - 1)}${ELLIPSIS}` : flat;
}

/** Structured rows kept in a collapsed result, before the card is expanded. */
export const COLLAPSED_RESULT_ROWS = 8;

export type SubagentRowTone = 'ok' | 'error' | 'running' | 'idle';

/** One line of a structured subagent result: who, what, and the state flushed right. */
export interface SubagentRow {
  key: string;
  /** Non-empty when this row represents a live or finished run whose thread can be opened. */
  runId?: string;
  /** Agent name for constructing a fallback thread tab stub when the run has left the live feed. */
  agent?: string;
  /** Identity for constructing a fallback thread tab stub when known. */
  identity?: string;
  /** Who it is for a person: an identity's first name or the agent name, never a run id. */
  label: string;
  /** Keeps the avatar's colour fixed for this agent. */
  seed: string;
  /** The corner dot, absent for a row that is not a live run. */
  avatar?: AgentState;
  /** What it is doing, says, or failed with. Truncates. */
  detail: string;
  /** The state word on the right, empty when the row has none. */
  state: string;
  tone: SubagentRowTone;
}

/** Builds a minimal run record so a tool row can open its thread tab even after the run leaves the live feed. */
export function stubRunFromRow(row: SubagentRow): SubagentRun | undefined {
  if (!row.runId) return undefined;
  const stateMap: Record<string, SubagentRun['state']> = {
    queued: 'queued',
    running: 'running',
    starting: 'running',
    started: 'running',
    complete: 'done',
    completed: 'done',
    done: 'done',
    failed: 'failed',
    error: 'failed',
    stopped: 'stopped',
  };
  return {
    runId: row.runId,
    agent: row.agent || row.seed || row.label,
    ...(row.identity ? { identity: row.identity } : {}),
    state: stateMap[row.state] ?? 'done',
    rawState: row.state || 'done',
    task: row.detail,
    cwd: '',
    startedAt: 0,
    lastUpdate: 0,
    tail: [],
  };
}

export type SubagentResultKind = 'agents' | 'run' | 'fleet' | 'status' | 'control';

/** A finished subagent result as the card shows it, narrowed from the wire details. */
export interface SubagentResultView {
  kind: SubagentResultKind;
  rows: SubagentRow[];
  /** The count under the rows, or a control action's one-line confirmation. */
  summary: string;
  tone: SubagentRowTone;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function parts(values: unknown[]): string {
  return values.filter((value): value is string => typeof value === 'string' && value.trim() !== '').join(' · ');
}

function stateAvatar(state: string): AgentState | undefined {
  if (state === 'failed' || state === 'error') return 'failed';
  if (state === 'running' || state === 'starting') return 'running';
  if (state === 'queued') return 'waiting';
  if (state === 'complete' || state === 'completed' || state === 'stopped') return 'done';
  return undefined;
}

function stateTone(state: string): SubagentRowTone {
  if (state === 'failed' || state === 'error') return 'error';
  if (state === 'complete' || state === 'completed') return 'ok';
  if (state === 'running' || state === 'starting') return 'running';
  return 'idle';
}

function countSummary(count: number, noun: string, t: typeof translate): string {
  if (noun === 'agent')
    return count === 0
      ? t('team.count.noAgents', 'no agents')
      : count === 1
        ? t('team.count.agent', '{count} agent', { count })
        : t('team.count.agents', '{count} agents', { count });
  return count === 0
    ? t('team.count.noRuns', 'no runs')
    : count === 1
      ? t('team.count.run', '{count} run', { count })
      : t('team.count.runs', '{count} runs', { count });
}

function agentsView(value: unknown, t: typeof translate): SubagentResultView {
  const rows = records(value).map((agent, index) => ({
    key: `${asString(agent.name)}-${index}`,
    label: asString(agent.name),
    seed: asString(agent.name),
    detail: preview(asString(agent.description)),
    state: asString(agent.source),
    tone: 'idle' as const,
  }));
  return { kind: 'agents', rows, summary: countSummary(rows.length, 'agent', t), tone: 'idle' };
}

function runView(value: unknown, t: typeof translate): SubagentResultView {
  const outcomes = records(value);
  const rows = outcomes.map((outcome, index) => {
    const runId = asString(outcome.runId);
    const agent = asString(outcome.agent);
    return {
      key: runId || `${agent}-${index}`,
      ...(runId ? { runId, agent } : {}),
      label: agent,
      seed: agent,
      avatar: (runId ? 'running' : 'failed') as AgentState,
      detail:
        preview(runId ? asString(outcome.task) : asString(outcome.error)) ||
        (runId ? '' : t('team.tool.unknownError', 'unknown error')),
      state: runId ? 'started' : 'failed',
      tone: (runId ? 'ok' : 'error') as SubagentRowTone,
    };
  });
  const started = rows.filter((row) => row.state === 'started').length;
  const failed = rows.length - started;
  return {
    kind: 'run',
    rows,
    summary:
      failed === 0
        ? t('team.count.started', '{count} started', { count: started })
        : t('team.count.startedFailed', '{started} started · {failed} failed', { started, failed }),
    tone: failed === 0 ? 'ok' : 'error',
  };
}

function fleetView(value: unknown, t: typeof translate): SubagentResultView {
  const rows = records(value).map((job, index) => {
    const runId = asString(job.runId);
    const agent = asString(job.agent);
    const identity = asString(job.identity) || undefined;
    const state = asString(job.status) || 'starting';
    const who = agentDisplay({ agent, identity });
    return {
      key: runId || `run-${index}`,
      ...(runId ? { runId, agent, ...(identity ? { identity } : {}) } : {}),
      label: who.name,
      seed: who.seed,
      avatar: stateAvatar(state),
      detail: preview(parts([who.role, job.currentTool, job.activityState, job.attentionReason, job.error])),
      state,
      tone: stateTone(state),
    };
  });
  return { kind: 'fleet', rows, summary: countSummary(rows.length, 'run', t), tone: 'idle' };
}

function statusView(details: Record<string, unknown>, t: typeof translate): SubagentResultView {
  const runId = asString(details.runId);
  const status = isRecord(details.status) ? details.status : undefined;
  const state = status ? asString(status.state) : '';
  if (!state) return { kind: 'status', rows: [], summary: t('team.tool.noStatusYet', 'no status yet'), tone: 'idle' };
  const agent = asString(status?.agent);
  const identity = asString(status?.identity) || undefined;
  const who = agentDisplay({ agent, identity });
  return {
    kind: 'status',
    rows: [
      {
        key: runId,
        ...(runId ? { runId, agent, ...(identity ? { identity } : {}) } : {}),
        label: who.name,
        seed: who.seed,
        avatar: stateAvatar(state),
        detail: preview(parts([who.role, status?.activityState, status?.summary, status?.error])),
        state,
        tone: stateTone(state),
      },
    ],
    summary: '',
    tone: stateTone(state),
  };
}

function controlView(summary: string, tone: SubagentRowTone): SubagentResultView {
  return { kind: 'control', rows: [], summary, tone };
}

/**
 * Narrows the wire `details` of a subagent result to the rows the card draws.
 * Null when they are not a finished subagent result at all, which is what a
 * partial update or an error message is: the card then falls back to the text.
 */
export function subagentResultView(
  details: unknown,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
): SubagentResultView | null {
  if (!isRecord(details) || details.partial === true) return null;
  if (Array.isArray(details.agents)) return agentsView(details.agents, t);
  if (Array.isArray(details.outcomes)) return runView(details.outcomes, t);
  if (isRecord(details.spawn) && Array.isArray(details.spawn.outcomes)) return runView(details.spawn.outcomes, t);
  if (Array.isArray(details.runs)) return fleetView(details.runs, t);
  if (Array.isArray(details.fleet)) return fleetView(details.fleet, t);
  if (isRecord(details.control)) {
    return controlView(t('team.tool.stopRequested', 'stop requested'), 'ok');
  }
  if (isRecord(details.steer)) {
    const state = asString(details.steer.state);
    return controlView(
      t('team.tool.steerState', 'steer {state}{message}', {
        state: subagentStateLabel(state, t),
        message: details.steer.message ? `: ${preview(asString(details.steer.message))}` : '',
      }),
      state === 'failed' ? 'error' : 'ok',
    );
  }
  if (typeof details.runId === 'string') return statusView(details, t);
  return null;
}

export interface IntercomCallSummary {
  action: string;
  /** The member or request the action addresses, empty for members and pending. */
  target: string;
  /** A one-line preview of the message body, empty when the action carries none. */
  message: string;
}

/** The intercom call header: action, its resolved target name, and what is being said. */
export function intercomCallSummary(args: Args, details?: unknown): IntercomCallSummary {
  const action = asString(args.action);
  const toName = isRecord(details) ? asString(details.toName).trim() : '';
  switch (action) {
    case 'send':
    case 'ask':
      return { action, target: toName || asString(args.to), message: preview(asString(args.message)) };
    case 'reply':
      return { action, target: asString(args.requestId), message: preview(asString(args.message)) };
    default:
      return { action, target: '', message: '' };
  }
}

export type IntercomOutcome = 'delivered' | 'queued' | 'replied' | 'answered' | 'none';

/**
 * The outcome line for a finished intercom call, read from the details the
 * tool attaches: a send is delivered or only queued, a reply confirms its
 * request, an ask carries the answer's sender.
 */
export function intercomOutcome(details: unknown): { outcome: IntercomOutcome; who: string; reply: string } {
  if (!isRecord(details)) return { outcome: 'none', who: '', reply: '' };
  if (details.delivered === true) return { outcome: 'delivered', who: asString(details.to), reply: '' };
  if (details.state === 'queued') return { outcome: 'queued', who: asString(details.to), reply: '' };
  if (typeof details.reply === 'string')
    return { outcome: 'answered', who: asString(details.from), reply: details.reply };
  if (typeof details.requestId === 'string' && typeof details.to === 'string') {
    return { outcome: 'replied', who: details.to, reply: '' };
  }
  return { outcome: 'none', who: '', reply: '' };
}

/**
 * The agent that sent an intercom message, from the tool's `sender` detail; empty
 * while the call runs or for a result recorded before the tool named its sender.
 */
export interface IntercomListRow {
  key: string;
  label: string;
  seed: string;
  detail: string;
  badge?: string;
}

export interface IntercomListView {
  kind: 'members' | 'pending';
  rows: IntercomListRow[];
}

/** Narrows `details.members` and `details.pending` to structured rows so cards never show raw tool JSON syntax. */
export function intercomListView(
  details: unknown,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
): IntercomListView | null {
  if (!isRecord(details)) return null;
  if (Array.isArray(details.members)) {
    const rows = records(details.members)
      .map((member, index): IntercomListRow | null => {
        const name = asString(member.name).trim();
        if (!name) return null;
        const agent = asString(member.agent).trim();
        const role = asString(member.role).trim();
        const taskSubject = isRecord(member.task) ? asString(member.task.subject).trim() : '';
        const detail = preview(parts([agent && agent !== name ? agent : '', taskSubject, role]));
        return {
          key: `${name}-${index}`,
          label: name,
          seed: agent || name,
          detail,
          ...(member.inline === true ? { badge: t('team.ui.inline', 'Inline') } : {}),
        };
      })
      .filter((row): row is IntercomListRow => row !== null);
    return rows.length > 0 ? { kind: 'members', rows } : null;
  }
  if (Array.isArray(details.pending)) {
    const rows = records(details.pending)
      .map((ask, index): IntercomListRow | null => {
        const id = asString(ask.id).trim();
        const from = asString(ask.from).trim();
        if (!id && !from) return null;
        const message = preview(asString(ask.message));
        return {
          key: id || `pending-${index}`,
          label: from || id,
          seed: from || id,
          detail: parts([from && id ? id : '', message]),
          badge: t('team.state.pending', 'pending'),
        };
      })
      .filter((row): row is IntercomListRow => row !== null);
    return rows.length > 0 ? { kind: 'pending', rows } : null;
  }
  return null;
}

export function intercomSender(details: unknown): string {
  return isRecord(details) ? asString(details.sender) : '';
}

type ActivityProps = Pick<ToolMessageRenderProps, 'args' | 'result' | 'isError'>;

/** One line per outgoing intercom message: who it went to and what it said. members and pending stay compact. */
export function intercomActivity(
  { args, result, isError }: ActivityProps,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
): string[] {
  if (isError) return [];
  const { action, target, message } = intercomCallSummary(args, result?.details);
  if (!message) return [];
  const who = (action === 'reply' ? intercomOutcome(result?.details).who : target) || t('team.activity.agent', 'agent');
  return [
    action === 'ask'
      ? t('team.activity.asks', '→ {who} asks "{message}"', { who, message })
      : t('team.activity.message', '→ {who} "{message}"', { who, message }),
  ];
}

/** One line per agent a subagent run starts, with its task. Status, agents and control calls stay compact. */
export function subagentActivity(
  { args, isError }: ActivityProps,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
): string[] {
  if (isError || args.action !== 'run') return [];
  return records(args.requests).flatMap((request) => {
    const agent = asString(request.agent);
    if (!agent) return [];
    const task = preview(asString(request.task));
    return [
      task
        ? t('team.activity.agentTask', 'Subagent {agent}: {task}', { agent, task })
        : t('team.activity.subagent', 'Subagent {agent}', { agent }),
    ];
  });
}

/** The new session's name and brief, so a hand-off reads in the conversation. */
export function startSessionActivity(
  { args, isError }: ActivityProps,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
): string[] {
  if (isError) return [];
  const name = asString(args.name);
  if (!name) return [];
  const brief = preview(asString(args.brief));
  return [
    brief
      ? t('team.activity.sessionBrief', 'Started session {name}: {brief}', { name, brief })
      : t('team.activity.session', 'Started session {name}', { name }),
  ];
}

export function subagentStateLabel(state: string, t: typeof translate): string {
  const labels: Record<string, string> = {
    queued: t('team.state.queued', 'queued'),
    running: t('team.state.running', 'running'),
    starting: t('team.state.starting', 'starting'),
    started: t('team.state.started', 'started'),
    complete: t('team.state.complete', 'complete'),
    completed: t('team.state.completed', 'completed'),
    done: t('team.state.done', 'done'),
    failed: t('team.state.failed', 'failed'),
    error: t('team.state.error', 'error'),
    stopped: t('team.state.stopped', 'stopped'),
    pending: t('team.state.pending', 'pending'),
    project: t('team.source.project', 'project'),
    user: t('team.source.user', 'user'),
    plugin: t('team.source.plugin', 'plugin'),
  };
  return labels[state] ?? state;
}
export function teamActionLabel(action: string, t: typeof translate): string {
  const labels: Record<string, string> = {
    agents: t('team.action.agents', 'agents'),
    run: t('team.action.run', 'run'),
    status: t('team.action.status', 'status'),
    stop: t('team.action.stop', 'stop'),
    steer: t('team.action.steer', 'steer'),
    members: t('team.action.members', 'members'),
    send: t('team.action.send', 'send'),
    ask: t('team.action.ask', 'ask'),
    reply: t('team.action.reply', 'reply'),
    pending: t('team.action.pending', 'pending'),
  };
  return labels[action] ?? action;
}
