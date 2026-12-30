import type { Path } from 'effect';

import type {
  WorkspaceDecisionBoundaryAuthor,
  WorkspaceRecord,
  WorkspaceCoordinationApproval,
  WorkspaceIdentity,
  WorkspaceIdentityInput,
} from './workspaceRecordTypes';

export const REGISTRY_FILE = 'workspaces.json';
export const REGISTRY_LOCK_FILE = 'workspaces.json.lock';
export const GIT_DIRECTORY = '.git';
export const COMMON_DIRECTORY_FILE = 'commondir';
/** Kept in the repository's git data, which moves with the checkout and is shared by its worktrees. */
export const WORKSPACE_MARKER_FILE = 'po-workspace-id';
export const DIRECTORY_MODE = 0o700;
export const FILE_MODE = 0o600;

export const DECISION_BOUNDARY_MAX_LENGTH = 2_000;

export type {
  WorkspaceDecisionBoundaryAuthor,
  WorkspaceRecord,
  WorkspaceCoordinationApproval,
  SetDecisionBoundaryResult,
  SetDelegationAuthorityResult,
  WorkspaceRegistry,
  WorkspaceRegistryOptions,
  WorkspaceIdentity,
  WorkspaceIdentityInput,
} from './workspaceRecordTypes';

export function normalizeDecisionBoundary(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > DECISION_BOUNDARY_MAX_LENGTH) {
    throw new Error(`Decision boundary must be at most ${DECISION_BOUNDARY_MAX_LENGTH} characters.`);
  }
  return trimmed;
}

export function parseDecisionBoundaryAuthor(value: unknown): WorkspaceDecisionBoundaryAuthor | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.kind === 'owner' && Object.keys(raw).length === 1) return { kind: 'owner' };
  if (
    raw.kind === 'member' &&
    typeof raw.sessionId === 'string' &&
    raw.sessionId.trim() !== '' &&
    Object.keys(raw).length === 2
  ) {
    return { kind: 'member', sessionId: raw.sessionId };
  }
  return undefined;
}

function parseNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseRecord(value: unknown, path: Pick<Path.Path, 'isAbsolute'>): WorkspaceRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id === '') return undefined;
  if (typeof record.root !== 'string' || !path.isAbsolute(record.root)) return undefined;
  const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name : undefined;
  const sandbox = typeof record.sandbox === 'string' && record.sandbox !== '' ? record.sandbox : undefined;
  const approval = record.coordination as
    | {
        root?: unknown;
        members?: unknown;
        coordinationRevision?: unknown;
        delegationAuthorityWorkspaceId?: unknown;
      }
    | undefined;
  const members = approval?.members;
  let coordination: WorkspaceCoordinationApproval | undefined;
  if (
    typeof approval?.root === 'string' &&
    path.isAbsolute(approval.root) &&
    Array.isArray(members) &&
    members.length > 0 &&
    members.every((member) => typeof member === 'string' && member !== '')
  ) {
    const memberIds = [...(members as string[])];
    const coordinationRevision = parseNonNegativeSafeInt(approval.coordinationRevision);
    const nominee =
      typeof approval.delegationAuthorityWorkspaceId === 'string' &&
      approval.delegationAuthorityWorkspaceId.trim() !== '' &&
      (approval.delegationAuthorityWorkspaceId === record.id ||
        memberIds.includes(approval.delegationAuthorityWorkspaceId))
        ? approval.delegationAuthorityWorkspaceId
        : undefined;
    coordination = {
      root: approval.root,
      members: memberIds,
      ...(coordinationRevision === undefined ? {} : { coordinationRevision }),
      ...(nominee === undefined ? {} : { delegationAuthorityWorkspaceId: nominee }),
    };
  }
  let decisionBoundary: string | undefined;
  if (typeof record.decisionBoundary === 'string') {
    const trimmed = record.decisionBoundary.trim();
    if (trimmed !== '' && trimmed.length <= DECISION_BOUNDARY_MAX_LENGTH) decisionBoundary = trimmed;
  }
  const decisionBoundaryRevision = parseNonNegativeSafeInt(record.decisionBoundaryRevision);
  const decisionBoundaryAuthor =
    decisionBoundary === undefined ? undefined : parseDecisionBoundaryAuthor(record.decisionBoundaryAuthor);
  const delegationAuthorityEpoch = parseNonNegativeSafeInt(record.delegationAuthorityEpoch);
  // Retired v4 `decisionAuthority` grant matrices on disk are intentionally ignored and never inferred into a nominee.
  return {
    id: record.id,
    root: record.root,
    ...(name === undefined ? {} : { name }),
    ...(record.kind === 'session' ? { kind: 'session' as const } : {}),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(typeof record.declaration === 'string' && record.declaration.trim() !== ''
      ? { declaration: record.declaration }
      : {}),
    ...(typeof record.repositoryId === 'string' && record.repositoryId !== ''
      ? { repositoryId: record.repositoryId }
      : {}),
    ...(typeof record.instructions === 'string' ? { instructions: record.instructions } : {}),
    ...(decisionBoundary === undefined ? {} : { decisionBoundary }),
    ...(decisionBoundaryRevision === undefined ? {} : { decisionBoundaryRevision }),
    ...(decisionBoundaryAuthor === undefined ? {} : { decisionBoundaryAuthor }),
    ...(delegationAuthorityEpoch === undefined ? {} : { delegationAuthorityEpoch }),
    ...(coordination === undefined ? {} : { coordination }),
  };
}

/** Parses registry file text; unusable content is reported and dropped. */
export function parseWorkspaceRecords(
  raw: string,
  filePath: string,
  notice: (message: string) => void,
  path: Pick<Path.Path, 'isAbsolute'>,
): WorkspaceRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    notice(`workspaces at ${filePath} are not valid JSON; none will be restored`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    notice(`workspaces at ${filePath} are not a list; none will be restored`);
    return [];
  }
  const records: WorkspaceRecord[] = [];
  for (const entry of parsed) {
    const record = parseRecord(entry, path);
    if (record === undefined) notice(`workspaces at ${filePath} contain an unusable entry; skipping it`);
    else if (!records.some((candidate) => candidate.id === record.id)) records.push(record);
  }
  return records;
}

export function serializeWorkspaceRecords(records: readonly WorkspaceRecord[]): string {
  return `${JSON.stringify(records, undefined, 2)}\n`;
}

export function assertWorkspaceRecord(record: WorkspaceRecord, path: Pick<Path.Path, 'isAbsolute'>): void {
  if (record.id === '' || !path.isAbsolute(record.root)) throw new Error('Invalid workspace record.');
}

/**
 * Replaced in place: registry order is the tie-break when checkouts are matched to workspaces. A record whose
 * optional metadata is undefined keeps the stored values, so rename, move and sync preserve workspace policy.
 */
export function withWorkspaceRecord(latest: readonly WorkspaceRecord[], record: WorkspaceRecord): WorkspaceRecord[] {
  const merge = (held: WorkspaceRecord): WorkspaceRecord => {
    const merged = { ...record };
    for (const key of ['sandbox', 'declaration', 'repositoryId', 'instructions'] as const) {
      if (record[key] === undefined && held[key] !== undefined) merged[key] = held[key];
    }
    if (record.kind === undefined && held.kind !== undefined) merged.kind = held.kind;
    if (record.coordination === undefined && held.coordination !== undefined) merged.coordination = held.coordination;
    if (record.decisionBoundaryRevision === undefined && held.decisionBoundaryRevision !== undefined) {
      merged.decisionBoundaryRevision = held.decisionBoundaryRevision;
      if (held.decisionBoundary !== undefined) merged.decisionBoundary = held.decisionBoundary;
      else delete merged.decisionBoundary;
      if (held.decisionBoundaryAuthor !== undefined) merged.decisionBoundaryAuthor = held.decisionBoundaryAuthor;
      else delete merged.decisionBoundaryAuthor;
    }
    const maxEpoch = Math.max(held.delegationAuthorityEpoch ?? 0, record.delegationAuthorityEpoch ?? 0);
    if (maxEpoch > 0 || held.delegationAuthorityEpoch !== undefined || record.delegationAuthorityEpoch !== undefined) {
      merged.delegationAuthorityEpoch = maxEpoch;
    }
    return merged;
  };
  return latest.some((held) => held.id === record.id)
    ? latest.map((held) => (held.id === record.id ? merge(held) : held))
    : [...latest, record];
}

/** The records that run on this host: those without a sandbox provider. */
export function localWorkspaceRecords(records: readonly WorkspaceRecord[]): WorkspaceRecord[] {
  return records.filter((record) => record.sandbox === undefined);
}

/** The records with the sandbox of `id` set or cleared, or undefined when `id` is not recorded. */
export function withWorkspaceSandbox(
  latest: readonly WorkspaceRecord[],
  id: string,
  sandbox: string | undefined,
): WorkspaceRecord[] | undefined {
  if (!latest.some((held) => held.id === id)) return undefined;
  return latest.map((held) => {
    if (held.id !== id) return held;
    const { sandbox: _previous, ...rest } = held;
    return sandbox === undefined || sandbox === '' ? rest : { ...rest, sandbox };
  });
}

/** The records with instructions set or cleared, or undefined when the id is not recorded. */
export function withWorkspaceInstructions(
  latest: readonly WorkspaceRecord[],
  id: string,
  instructions: string | undefined,
): WorkspaceRecord[] | undefined {
  if (!latest.some((held) => held.id === id)) return undefined;
  return latest.map((held) => {
    if (held.id !== id) return held;
    const { instructions: _previous, ...rest } = held;
    return instructions === undefined || instructions === '' ? rest : { ...rest, instructions };
  });
}

/** The records with a coordination approval set or cleared, or undefined when the id is not recorded. */
export function withWorkspaceCoordination(
  latest: readonly WorkspaceRecord[],
  id: string,
  coordination: WorkspaceCoordinationApproval | undefined,
): WorkspaceRecord[] | undefined {
  if (!latest.some((held) => held.id === id)) return undefined;
  return latest.map((held) => {
    if (held.id !== id) return held;
    const { coordination: _previous, ...rest } = held;
    const nextEpoch = (held.delegationAuthorityEpoch ?? 0) + 1;
    if (coordination === undefined) {
      return { ...rest, delegationAuthorityEpoch: nextEpoch };
    }
    const nextCoordinationRevision = (held.coordination?.coordinationRevision ?? 0) + 1;
    const members = [...coordination.members];
    const nominee =
      coordination.delegationAuthorityWorkspaceId !== undefined &&
      (coordination.delegationAuthorityWorkspaceId === id ||
        members.includes(coordination.delegationAuthorityWorkspaceId))
        ? coordination.delegationAuthorityWorkspaceId
        : undefined;
    return {
      ...rest,
      delegationAuthorityEpoch: nextEpoch,
      coordination: {
        root: coordination.root,
        members,
        coordinationRevision: nextCoordinationRevision,
        ...(nominee === undefined ? {} : { delegationAuthorityWorkspaceId: nominee }),
      },
    };
  });
}

/**
 * Sets or clears `decisionBoundary` for `id`, persisting `decisionBoundaryAuthor` atomically and advancing
 * `decisionBoundaryRevision` monotonically. When `expectedRevision` is supplied, rejects stale writes.
 */
export function withWorkspaceDecisionBoundary(
  latest: readonly WorkspaceRecord[],
  id: string,
  decisionBoundary: string | null,
  author: WorkspaceDecisionBoundaryAuthor,
  expectedRevision?: number,
):
  | { readonly ok: true; readonly records: WorkspaceRecord[]; readonly record: WorkspaceRecord }
  | { readonly ok: false; readonly reason: 'not_found' | 'stale'; readonly currentRevision?: number } {
  const held = latest.find((candidate) => candidate.id === id);
  if (held === undefined) return { ok: false, reason: 'not_found' };
  const currentRevision = held.decisionBoundaryRevision ?? 0;
  if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
    return { ok: false, reason: 'stale', currentRevision };
  }
  const normalized = normalizeDecisionBoundary(decisionBoundary);
  const validatedAuthor = parseDecisionBoundaryAuthor(author);
  if (validatedAuthor === undefined) throw new Error('Invalid workspace decision boundary author.');
  const nextRevision = currentRevision + 1;
  let updatedRecord: WorkspaceRecord | undefined;
  const records = latest.map((candidate) => {
    if (candidate.id !== id) return candidate;
    const {
      decisionBoundary: _prevText,
      decisionBoundaryAuthor: _prevAuthor,
      decisionBoundaryRevision: _prevRev,
      ...rest
    } = candidate;
    updatedRecord =
      normalized === undefined
        ? { ...rest, decisionBoundaryRevision: nextRevision }
        : {
            ...rest,
            decisionBoundary: normalized,
            decisionBoundaryRevision: nextRevision,
            decisionBoundaryAuthor: validatedAuthor,
          };
    return updatedRecord;
  });
  return { ok: true, records, record: updatedRecord! };
}

/**
 * Sets or clears the single optional `delegationAuthorityWorkspaceId` on an approved coordinator chart.
 * Always advances `delegationAuthorityEpoch` on the WorkspaceRecord and `coordinationRevision` on `coordination`.
 */
export function withWorkspaceDelegationAuthority(
  latest: readonly WorkspaceRecord[],
  id: string,
  nomineeWorkspaceId: string | null,
  expectedCoordinationRevision?: number,
):
  | { readonly ok: true; readonly records: WorkspaceRecord[]; readonly record: WorkspaceRecord }
  | {
      readonly ok: false;
      readonly reason: 'not_found' | 'not_coordinator' | 'ineligible' | 'stale';
      readonly currentRevision?: number;
    } {
  const held = latest.find((candidate) => candidate.id === id);
  if (held === undefined) return { ok: false, reason: 'not_found' };
  if (held.coordination === undefined) return { ok: false, reason: 'not_coordinator' };
  const currentRevision = held.coordination.coordinationRevision ?? 1;
  if (expectedCoordinationRevision !== undefined && currentRevision !== expectedCoordinationRevision) {
    return { ok: false, reason: 'stale', currentRevision };
  }
  if (nomineeWorkspaceId !== null) {
    const inChart = nomineeWorkspaceId === id || held.coordination.members.includes(nomineeWorkspaceId);
    const nominee = latest.find((candidate) => candidate.id === nomineeWorkspaceId);
    if (!inChart || nominee === undefined || nominee.kind === 'session' || nominee.sandbox !== undefined) {
      return { ok: false, reason: 'ineligible' };
    }
  }
  const nextEpoch = (held.delegationAuthorityEpoch ?? 0) + 1;
  const nextCoordinationRevision = currentRevision + 1;
  let updatedRecord: WorkspaceRecord | undefined;
  const records = latest.map((candidate) => {
    if (candidate.id !== id || candidate.coordination === undefined) return candidate;
    const { delegationAuthorityWorkspaceId: _prevNominee, ...coordRest } = candidate.coordination;
    updatedRecord = {
      ...candidate,
      delegationAuthorityEpoch: nextEpoch,
      coordination: {
        ...coordRest,
        members: [...candidate.coordination.members],
        coordinationRevision: nextCoordinationRevision,
        ...(nomineeWorkspaceId === null ? {} : { delegationAuthorityWorkspaceId: nomineeWorkspaceId }),
      },
    };
    return updatedRecord;
  });
  return { ok: true, records, record: updatedRecord! };
}

/** The git directory named by a `.git` file's `gitdir:` line, relative paths resolved from the root. */
export function gitFileTarget(
  repositoryRoot: string,
  content: string,
  path: Pick<Path.Path, 'resolve'>,
): string | undefined {
  const match = /^gitdir:\s*(.+)$/imu.exec(content.trim());
  return match?.[1] ? path.resolve(repositoryRoot, match[1].trim()) : undefined;
}

export function parseWorkspaceMarker(content: string): string | undefined {
  const id = content.trim();
  return id === '' ? undefined : id;
}

/**
 * Matches the requested declaration by root or marker membership without checking disk.
 * Root-only requests prefer undeclared records, then declared siblings in registry order.
 */
export function matchWorkspace(
  input: WorkspaceIdentityInput,
):
  | { readonly kind: 'exact'; readonly record: WorkspaceRecord }
  | { readonly kind: 'owner'; readonly record: WorkspaceRecord }
  | undefined {
  const candidates =
    input.declaration === undefined
      ? [
          ...input.records.filter((record) => record.declaration === undefined),
          ...input.records.filter((record) => record.declaration !== undefined),
        ]
      : input.records.filter((record) => record.declaration === input.declaration);
  const exact = candidates.find((record) => record.root === input.checkoutRoot);
  if (exact !== undefined) return { kind: 'exact', record: exact };
  const owner =
    input.marker === undefined
      ? undefined
      : candidates.find((record) => (record.repositoryId ?? record.id) === input.marker);
  return owner === undefined ? undefined : { kind: 'owner', record: owner };
}

/** Completes an identity once the owner's root existence is known. */
export function resolveWorkspaceIdentity(
  input: WorkspaceIdentityInput,
  match: ReturnType<typeof matchWorkspace>,
  ownerExists: boolean,
  randomId: () => string,
): WorkspaceIdentity {
  if (match?.kind === 'exact') return { id: match.record.id, root: match.record.root, moved: false };
  if (match?.kind === 'owner') {
    return ownerExists
      ? { id: match.record.id, root: match.record.root, moved: false }
      : { id: match.record.id, root: input.checkoutRoot, moved: true };
  }
  const id = (input.declaration === undefined ? input.marker : undefined) ?? (input.newId ?? randomId)();
  return { id, root: input.checkoutRoot, moved: false };
}
