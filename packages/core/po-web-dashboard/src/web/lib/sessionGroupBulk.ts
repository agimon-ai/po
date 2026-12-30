import type { SessionGroupBulkResult } from '@agimon-ai/po-core/web';

import type { SessionSummary, WorkspaceSummary } from '../../types/hub';
import { asWorkspace } from './workspaceSummary';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses a host bulk session-group HTTP response into the 6 structured UI outcomes without inventing counts. */
export function parseSessionGroupBulkResponse(input: {
  ok: boolean;
  status: number;
  body: unknown;
  unreachableMessage?: string;
  fallbackError?: string;
}): SessionGroupBulkResult {
  if (input.status === 0) {
    return {
      error: input.unreachableMessage ?? 'The cockpit hub is unreachable.',
      kind: 'unreachable',
      status: 0,
    };
  }
  const body = input.body;
  if (input.ok) {
    if (isRecord(body) && typeof body.sessions === 'number' && Number.isFinite(body.sessions) && body.sessions >= 0) {
      return { ok: true, sessions: body.sessions };
    }
    return {
      error: input.fallbackError ?? 'The host returned an unexpected response.',
      kind: 'failed',
      status: input.status,
    };
  }
  const error =
    isRecord(body) && typeof body.error === 'string' && body.error.trim() !== ''
      ? body.error
      : (input.fallbackError ?? `The host answered ${String(input.status)}.`);
  if (
    (input.status === 409 || input.status === 500) &&
    isRecord(body) &&
    typeof body.sessions === 'number' &&
    Number.isFinite(body.sessions) &&
    body.sessions >= 0 &&
    Array.isArray(body.failed) &&
    body.failed.every((entry): entry is string => typeof entry === 'string')
  ) {
    return {
      error,
      kind: 'partial',
      status: input.status,
      sessions: body.sessions,
      failed: body.failed,
    };
  }
  if (input.status === 400) return { error, kind: 'validation', status: input.status };
  if (input.status === 401 || input.status === 403) return { error, kind: 'forbidden', status: input.status };
  return { error, kind: 'failed', status: input.status };
}

/** Normalizes structured or legacy rail action outcomes into a canonical bulk result. */
export function normalizeSessionGroupBulkOutcome(
  result: SessionGroupBulkResult | { error: string } | undefined,
): SessionGroupBulkResult {
  if (result === undefined) return { ok: true, sessions: 1 };
  if ('ok' in result) return result;
  if ('kind' in result) return result;
  return { error: result.error, kind: 'failed' };
}

/** Validates every workspace entry in a host snapshot; rejects the whole response if any record is malformed. */
export function parseStrictHostWorkspaces(body: unknown): WorkspaceSummary[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.workspaces)) return undefined;
  const workspaces: WorkspaceSummary[] = [];
  for (const entry of body.workspaces) {
    const parsed = asWorkspace(entry);
    if (parsed === undefined || parsed.id === '') return undefined;
    workspaces.push(parsed);
  }
  return workspaces;
}

/** Validates every session summary in a host snapshot; rejects the whole response if any record is malformed. */
export function parseStrictHostSessions(body: unknown): SessionSummary[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.sessions)) return undefined;
  const sessions: SessionSummary[] = [];
  for (const entry of body.sessions) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      entry.id === '' ||
      typeof entry.name !== 'string' ||
      typeof entry.workspaceId !== 'string' ||
      entry.workspaceId === '' ||
      (entry.groups !== undefined &&
        (!Array.isArray(entry.groups) || !entry.groups.every((group) => typeof group === 'string')))
    ) {
      return undefined;
    }
    sessions.push(entry as unknown as SessionSummary);
  }
  return sessions;
}
