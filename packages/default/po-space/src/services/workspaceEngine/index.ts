import type { PoSpacePartitionTarget } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { validateRelativePath } from '../space';
import type { SpaceArtifactLink } from '../spaceInspection';
export const MAX_EXPLICIT_ARTIFACT_LINK_ID_LENGTH = 128;
export const MAX_EXPLICIT_ARTIFACT_SPACE_ID_LENGTH = 128;
export const MAX_EXPLICIT_ARTIFACT_PATH_LENGTH = 512;

const ALLOWED_LINK_KEYS = new Set(['kind', 'id', 'spaceId', 'path', 'partition']);
const ALLOWED_ROOT_PARTITION_KEYS = new Set(['kind']);
const ALLOWED_PERSONAL_PARTITION_KEYS = new Set(['kind', 'parentSpaceId']);
const WHITESPACE = /\s/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

export function isSafeToken(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !WHITESPACE.test(value) &&
    !hasControlChar(value)
  );
}

function isSafeSpaceId(value: unknown): value is string {
  if (!isSafeToken(value, MAX_EXPLICIT_ARTIFACT_SPACE_ID_LENGTH)) return false;
  return !value.includes('/') && !value.includes('\\') && value !== '.' && value !== '..';
}

function parsePartition(
  raw: unknown,
): { readonly ok: true; readonly value?: PoSpacePartitionTarget } | { readonly ok: false } {
  if (raw === undefined) return { ok: true };
  if (!isPlainObject(raw)) return { ok: false };
  if (raw.kind === 'root') {
    return hasOnlyKeys(raw, ALLOWED_ROOT_PARTITION_KEYS) ? { ok: true } : { ok: false };
  }
  if (raw.kind === 'personal-in-space') {
    if (!hasOnlyKeys(raw, ALLOWED_PERSONAL_PARTITION_KEYS)) return { ok: false };
    if (!isSafeSpaceId(raw.parentSpaceId)) return { ok: false };
    return {
      ok: true,
      value: Object.freeze({
        kind: 'personal-in-space' as const,
        parentSpaceId: raw.parentSpaceId,
      }),
    };
  }
  return { ok: false };
}

/**
 * Strictly parses a single explicit, structured task/objective artifact link record.
 * Rejects free text, whitespace/control chars in identifiers, unsafe paths/spaceIds,
 * unknown or forged keys (such as grants/permissions/audience/summary), and malformed partitions.
 */
export function parseExplicitSpaceArtifactLink(raw: unknown): SpaceArtifactLink | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (!hasOnlyKeys(raw, ALLOWED_LINK_KEYS)) return undefined;

  const kind = raw.kind;
  if (kind !== 'task' && kind !== 'objective') return undefined;

  const id = raw.id;
  if (!isSafeToken(id, MAX_EXPLICIT_ARTIFACT_LINK_ID_LENGTH)) return undefined;

  const spaceId = raw.spaceId;
  if (!isSafeSpaceId(spaceId)) return undefined;

  const rawPath = raw.path;
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.length > MAX_EXPLICIT_ARTIFACT_PATH_LENGTH ||
    hasControlChar(rawPath)
  ) {
    return undefined;
  }

  let normalizedPath: string;
  try {
    normalizedPath = validateRelativePath(rawPath);
  } catch {
    return undefined;
  }

  const partition = parsePartition(raw.partition);
  if (!partition.ok) return undefined;

  return Object.freeze({
    kind,
    id,
    spaceId,
    path: normalizedPath,
    ...(partition.value ? { partition: partition.value } : {}),
  });
}

export function linkDedupKey(link: SpaceArtifactLink): string {
  const partition = link.partition;
  const partitionKey =
    partition?.kind === 'personal-in-space' ? `personal-in-space:${partition.parentSpaceId}` : 'root';
  return `${link.kind}\0${link.id}\0${link.spaceId}\0${link.path}\0${partitionKey}`;
}

type Engine = { readonly parseExplicitSpaceArtifactLink: typeof parseExplicitSpaceArtifactLink };
export const WorkspaceEngine = defineServiceContract<Engine>()('po/space-preparation', {
  scope: 'workspace',
  description: 'Validate explicit Space artifact links.',
});
export const makeWorkspaceEngine = Effect.sync((): Engine => ({ parseExplicitSpaceArtifactLink }));
