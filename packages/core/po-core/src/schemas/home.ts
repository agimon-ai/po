/** Compact, read-only operational summaries. Detailed state stays with its package. */
export type HomeKind = 'decision' | 'failure' | 'blocked' | 'running' | 'queued' | 'paused' | 'completed';
export type HomeCoverage = 'ready' | 'partial' | 'unavailable';

export interface HomeContribution {
  version: 1;
  label: string;
  /** Frontend presentation only, not part of the Home snapshot. */
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  /** The existing channel frame type owned by this package. */
  source: string;
  /** Existing session activity group, when the host supports opening it. */
  destination?: string;
}

export interface HomeEntity {
  /** Canonical within the source and workspace, including run generation or opaque graph identity. */
  id: string;
  kind: HomeKind;
  title: string;
  detail?: string;
  updatedAt: string;
  sessionId: string;
  /** Every additional session whose information this entity contains. Checked before counting. */
  relatedSessionIds?: readonly string[];
}

export interface HomeProjection {
  coverage: HomeCoverage;
  entities: readonly HomeEntity[];
}

export interface HomeItem extends Omit<HomeEntity, 'relatedSessionIds'> {
  source: string;
  workspaceId?: string;
}

export interface HomeSourceStatus {
  source: string;
  workspaceId?: string;
  coverage: HomeCoverage;
  counts?: Record<HomeKind, number>;
}

export interface HomeQuery {
  source?: string;
  workspaceId?: string;
}

export interface HomeRequest extends HomeQuery {
  offset?: number;
  limit?: number;
}

export interface HomeSnapshot {
  version: 1;
  observedAt: string;
  sources: HomeSourceStatus[];
  /** Attention rows only. Working and finished entities are represented by counts. */
  items: HomeItem[];
  total: number;
  counts: Record<HomeKind, number>;
  nextOffset?: number;
  /** The newest running, queued and completed entities, newest first. Absent from older hosts. */
  recent?: HomeItem[];
}

export const HOME_PAGE_LIMIT = 50;
export const HOME_RECENT_LIMIT = 20;
export const HOME_RECENT_KINDS: readonly HomeKind[] = ['running', 'queued', 'completed'];
export const HOME_ENTITY_LIMIT = 1_000;
export const HOME_KINDS: readonly HomeKind[] = [
  'decision',
  'failure',
  'blocked',
  'running',
  'queued',
  'paused',
  'completed',
];

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input);
}

function text(input: unknown, limit = 256): input is string {
  return typeof input === 'string' && input.trim().length > 0 && input.length <= limit;
}

function timestamp(input: unknown): input is string {
  return text(input, 64) && Number.isFinite(Date.parse(input));
}

function coverage(input: unknown): input is HomeCoverage {
  return input === 'ready' || input === 'partial' || input === 'unavailable';
}

export function parseHomeContribution(input: unknown): HomeContribution | null {
  if (!record(input) || input.version !== 1 || !text(input.label, 80) || !text(input.source, 128)) return null;
  if (input.destination !== undefined && !text(input.destination, 128)) return null;
  if (input.translateLabel !== undefined && typeof input.translateLabel !== 'function') return null;
  return {
    version: 1,
    label: input.label,
    ...(input.translateLabel === undefined
      ? {}
      : { translateLabel: input.translateLabel as NonNullable<HomeContribution['translateLabel']> }),
    source: input.source,
    ...(input.destination === undefined ? {} : { destination: input.destination }),
  };
}

export function parseHomeEntity(input: unknown): HomeEntity | null {
  if (!record(input) || !text(input.id, 512) || !text(input.sessionId) || !text(input.title, 160)) return null;
  if (!HOME_KINDS.includes(input.kind as HomeKind) || !timestamp(input.updatedAt)) return null;
  if (input.detail !== undefined && !text(input.detail, 320)) return null;
  if (
    input.relatedSessionIds !== undefined &&
    (!Array.isArray(input.relatedSessionIds) ||
      input.relatedSessionIds.length > 64 ||
      !input.relatedSessionIds.every((id) => text(id)))
  )
    return null;
  return {
    id: input.id,
    kind: input.kind as HomeKind,
    title: input.title,
    updatedAt: input.updatedAt,
    sessionId: input.sessionId,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.relatedSessionIds === undefined ? {} : { relatedSessionIds: input.relatedSessionIds as string[] }),
  };
}

/** Reject a malformed source, rather than turning invalid records into a healthy count. */
export function parseHomeProjection(input: unknown): HomeProjection | null {
  if (
    !record(input) ||
    !coverage(input.coverage) ||
    !Array.isArray(input.entities) ||
    input.entities.length > HOME_ENTITY_LIMIT
  )
    return null;
  const entities: HomeEntity[] = [];
  for (const value of input.entities) {
    const entity = parseHomeEntity(value);
    if (entity === null) return null;
    entities.push(entity);
  }
  if (input.coverage === 'unavailable' && entities.length > 0) return null;
  return { coverage: input.coverage, entities };
}

function parseHomeCounts(input: unknown): Record<HomeKind, number> | null {
  if (!record(input)) return null;
  const counts = {} as Record<HomeKind, number>;
  for (const kind of HOME_KINDS) {
    const count = input[kind];
    if (!Number.isSafeInteger(count) || (count as number) < 0) return null;
    counts[kind] = count as number;
  }
  return counts;
}

function parseHomeItems(input: readonly unknown[], kinds: readonly HomeKind[]): HomeItem[] | null {
  const items: HomeItem[] = [];
  for (const value of input) {
    const entity = parseHomeEntity(value);
    if (
      entity === null ||
      !kinds.includes(entity.kind) ||
      !record(value) ||
      !text(value.source, 128) ||
      (value.workspaceId !== undefined && !text(value.workspaceId))
    )
      return null;
    const { relatedSessionIds: _related, ...publicEntity } = entity;
    items.push({
      ...publicEntity,
      source: value.source,
      ...(value.workspaceId === undefined ? {} : { workspaceId: value.workspaceId }),
    });
  }
  return items;
}
export function parseHomeSnapshot(input: unknown): HomeSnapshot | null {
  if (
    !record(input) ||
    input.version !== 1 ||
    !timestamp(input.observedAt) ||
    !Array.isArray(input.items) ||
    input.items.length > HOME_PAGE_LIMIT ||
    !Array.isArray(input.sources) ||
    input.sources.length > 5_000 ||
    !Number.isSafeInteger(input.total) ||
    (input.total as number) < 0 ||
    !record(input.counts)
  )
    return null;
  const counts = parseHomeCounts(input.counts);
  if (
    counts === null ||
    counts.decision + counts.failure + counts.blocked + counts.paused !== input.total ||
    input.items.length > input.total
  )
    return null;
  const items = parseHomeItems(input.items, ['decision', 'failure', 'blocked', 'paused']);
  if (items === null) return null;
  let recent: HomeItem[] | undefined;
  if (input.recent !== undefined) {
    if (!Array.isArray(input.recent) || input.recent.length > HOME_RECENT_LIMIT) return null;
    const parsed = parseHomeItems(input.recent, HOME_RECENT_KINDS);
    if (parsed === null) return null;
    recent = parsed;
  }
  const sources: HomeSourceStatus[] = [];
  for (const value of input.sources) {
    if (
      !record(value) ||
      !text(value.source, 128) ||
      !coverage(value.coverage) ||
      (value.workspaceId !== undefined && !text(value.workspaceId))
    )
      return null;
    const sourceCounts = value.counts === undefined ? undefined : parseHomeCounts(value.counts);
    if (sourceCounts === null) return null;
    sources.push({
      source: value.source,
      coverage: value.coverage,
      ...(sourceCounts === undefined ? {} : { counts: sourceCounts }),
      ...(value.workspaceId === undefined ? {} : { workspaceId: value.workspaceId }),
    });
  }
  if (
    input.nextOffset !== undefined &&
    (!Number.isSafeInteger(input.nextOffset) ||
      (input.nextOffset as number) <= 0 ||
      (input.nextOffset as number) >= (input.total as number))
  )
    return null;
  return {
    version: 1,
    observedAt: input.observedAt,
    items,
    sources,
    total: input.total as number,
    counts,
    ...(input.nextOffset === undefined ? {} : { nextOffset: input.nextOffset as number }),
    ...(recent === undefined ? {} : { recent }),
  };
}
