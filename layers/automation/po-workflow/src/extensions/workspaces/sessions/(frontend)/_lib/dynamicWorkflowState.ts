import type {
  DynamicWorkflowAgent,
  DynamicWorkflowSnapshot,
  DynamicWorkflowStatus,
} from '../../../../../types/dynamicWorkflow';
import { splitHostQualifiedId } from './workflowActivity';

const STATUSES: readonly string[] = ['pending', 'running', 'completed', 'failed', 'stopped', 'skipped'];
const SHAPE_KINDS = ['step', 'sequence', 'parallel', 'branch', 'foreach'];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function count(value: unknown): boolean {
  return finite(value) && Number.isSafeInteger(value) && value >= 0;
}
function status(value: unknown): value is DynamicWorkflowStatus {
  return typeof value === 'string' && STATUSES.includes(value);
}
function named(value: unknown): value is Record<string, unknown> {
  return record(value) && typeof value.key === 'string' && typeof value.label === 'string';
}
function timing(value: Record<string, unknown>): boolean {
  return (
    (value.startedAt === undefined || finite(value.startedAt)) &&
    (value.finishedAt === undefined || finite(value.finishedAt)) &&
    (value.error === undefined || typeof value.error === 'string')
  );
}
function shape(value: unknown, depth = 0): boolean {
  return (
    depth < 128 &&
    named(value) &&
    typeof value.kind === 'string' &&
    SHAPE_KINDS.includes(value.kind) &&
    Array.isArray(value.children) &&
    value.children.every((child: unknown) => shape(child, depth + 1))
  );
}
function agent(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.runId === 'string' &&
    value.runId.length > 0 &&
    (value.session === undefined || value.session === true) &&
    status(value.status) &&
    value.status !== 'pending' &&
    value.status !== 'skipped'
  );
}
function phase(value: unknown): boolean {
  return (
    named(value) &&
    status(value.status) &&
    status(value.executionStatus) &&
    timing(value) &&
    Array.isArray(value.agents) &&
    value.agents.every(agent)
  );
}
function item(value: unknown): boolean {
  return (
    named(value) &&
    count(value.index) &&
    status(value.status) &&
    Array.isArray(value.phases) &&
    value.phases.every(phase)
  );
}
function group(value: unknown): boolean {
  return (
    named(value) &&
    count(value.total) &&
    typeof value.truncated === 'boolean' &&
    (value.concurrency === undefined || (count(value.concurrency) && value.concurrency !== 0)) &&
    record(value.counts) &&
    STATUSES.every((key) => count((value.counts as Record<string, unknown>)[key])) &&
    Array.isArray(value.items) &&
    value.items.every(item)
  );
}
function run(value: unknown): boolean {
  return (
    named(value) &&
    typeof value.workflowId === 'string' &&
    status(value.status) &&
    status(value.executionStatus) &&
    finite(value.startedAt) &&
    timing(value) &&
    shape(value.shape) &&
    Array.isArray(value.groups) &&
    value.groups.every(group)
  );
}

/** Validate every field the two presentations read before admitting a transport frame. */
export function parseWorkflowSnapshot(value: unknown): DynamicWorkflowSnapshot | null {
  if (
    !record(value) ||
    value.version !== 1 ||
    !count(value.revision) ||
    typeof value.sessionId !== 'string' ||
    !Array.isArray(value.runs) ||
    !value.runs.every(run) ||
    (value.unlinkedAgents !== undefined &&
      (!Array.isArray(value.unlinkedAgents) ||
        value.unlinkedAgents.length > 1000 ||
        !value.unlinkedAgents.every(agent)))
  )
    return null;
  return value as unknown as DynamicWorkflowSnapshot;
}

/** Session identity is checked by the channel before this monotonic fold. */
export function nextWorkflowSnapshot(
  current: DynamicWorkflowSnapshot | null,
  next: DynamicWorkflowSnapshot,
): DynamicWorkflowSnapshot {
  return current !== null && next.revision <= current.revision ? current : next;
}
export function qualifyForOwningHost(id: string, expectedHostId?: string) {
  if (!id.trim() || id !== id.trim() || /[\p{Cc}\p{Cs}]/u.test(id)) return;
  if (!id.includes('/')) return expectedHostId ? expectedHostId + '/' + id : id;
  const parts = splitHostQualifiedId(id);
  return parts && parts.hostId === expectedHostId && !parts.localId.includes('/') ? id : undefined;
}
export function agentsOf(snapshot: DynamicWorkflowSnapshot) {
  return [
    ...snapshot.runs.flatMap((run) =>
      run.groups.flatMap((group) =>
        group.items.flatMap((item) =>
          item.phases.flatMap((phase) =>
            phase.agents.map((agent) => ({ ...agent, phase: phase.label, workflow: run.label })),
          ),
        ),
      ),
    ),
    ...(snapshot.unlinkedAgents ?? []).map((agent) => ({ ...agent, workflow: undefined, phase: undefined })),
  ];
}
export function ownedSnapshot(sessionId: string, snapshot: DynamicWorkflowSnapshot) {
  const host = splitHostQualifiedId(sessionId)?.hostId;
  if (qualifyForOwningHost(snapshot.sessionId, host) !== sessionId) return;
  if (agentsOf(snapshot).some((agent) => !qualifyForOwningHost(agent.runId, host))) return;
  if (!host) return snapshot;
  const qualify = (agent: DynamicWorkflowAgent) => ({
    ...agent,
    runId: qualifyForOwningHost(agent.runId, host)!,
  });
  return {
    ...snapshot,
    sessionId,
    unlinkedAgents: snapshot.unlinkedAgents?.map(qualify),
    runs: snapshot.runs.map((run) => ({
      ...run,
      groups: run.groups.map((group) => ({
        ...group,
        items: group.items.map((item) => ({
          ...item,
          phases: item.phases.map((phase) => ({ ...phase, agents: phase.agents.map(qualify) })),
        })),
      })),
    })),
  };
}
