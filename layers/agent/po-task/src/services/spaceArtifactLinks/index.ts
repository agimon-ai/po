import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { TaskArtifactLink, TaskDocument } from '../../models/task';
import { resolveAuthorizedAudience, type TaskIntelligenceSourceContext } from '../intelligenceContribution/authority';

export const PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE = 'po/spaceArtifactLinksRegistry';

export const MAX_TASK_ARTIFACT_SPACE_ID_LENGTH = 128;
export const MAX_TASK_ARTIFACT_PATH_LENGTH = 512;

export interface SpaceArtifactLinkQuery {
  readonly authority: IntelligenceAuthorityContext;
  readonly signal: AbortSignal;
  readonly linkKind?: 'task' | 'objective';
  readonly linkId?: string;
  readonly spaceId?: string;
  readonly maxItems?: number;
}

export interface ExplicitTaskSpaceArtifactLink {
  readonly kind: 'task';
  readonly id: string;
  readonly spaceId: string;
  readonly path: string;
  readonly partition?: { readonly kind: 'personal-in-space'; readonly parentSpaceId: string };
}

export interface SpaceArtifactLinkProducer {
  readonly id: string;
  readonly kind: 'task' | 'objective';
  list(
    query: SpaceArtifactLinkQuery,
  ): Promise<readonly ExplicitTaskSpaceArtifactLink[]> | readonly ExplicitTaskSpaceArtifactLink[];
}

export interface SpaceArtifactLinkRegistry {
  register(producer: SpaceArtifactLinkProducer): { dispose(): void };
}

/**
 * Local structural contract over `po/spaceArtifactLinksRegistry` so
 * `@agimon-ai/po-task` can register explicit store-owned task artifact links
 * without adding a cross-package dependency on `@agimon-ai/po-space`.
 */
export const SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT = defineServiceContract<SpaceArtifactLinkRegistry>()(
  PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE,
  {
    scope: 'session',
    description: 'Register trusted store-owned task or objective explicit artifact link producers for this session.',
  },
);

export interface TaskSpaceArtifactLinkProducerOptions {
  readonly getDocument: () => TaskDocument | undefined;
  readonly getSourceContext: () => TaskIntelligenceSourceContext | undefined;
  readonly isActive?: () => boolean;
}

const ALLOWED_LINK_KEYS = new Set(['spaceId', 'path', 'partition']);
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

function isSafeSpaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TASK_ARTIFACT_SPACE_ID_LENGTH &&
    !WHITESPACE.test(value) &&
    !hasControlChar(value) &&
    !value.includes('/') &&
    !value.includes('\\') &&
    value !== '.' &&
    value !== '..'
  );
}

function normalizeRelativeArtifactPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TASK_ARTIFACT_PATH_LENGTH) return undefined;
  if (hasControlChar(raw) || raw.includes('\\')) return undefined;
  if (raw.startsWith('/')) return undefined;
  const segments = raw.split('/');
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return undefined;
    normalized.push(segment);
  }
  return normalized.length > 0 ? normalized.join('/') : undefined;
}

/**
 * Strictly validates a single store-owned task artifact link record.
 * Rejects extra/forged keys (grants, summary, audience, id, kind), control chars,
 * whitespace in spaceId, unsafe paths, and malformed partitions.
 */
export function parseTaskArtifactLink(raw: unknown): TaskArtifactLink | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (!hasOnlyKeys(raw, ALLOWED_LINK_KEYS)) return undefined;
  if (!isSafeSpaceId(raw.spaceId)) return undefined;
  const path = normalizeRelativeArtifactPath(raw.path);
  if (!path) return undefined;

  const rawPartition = raw.partition;
  if (rawPartition === undefined) {
    return Object.freeze({ spaceId: raw.spaceId, path });
  }
  if (!isPlainObject(rawPartition)) return undefined;
  if (rawPartition.kind === 'root') {
    return hasOnlyKeys(rawPartition, ALLOWED_ROOT_PARTITION_KEYS)
      ? Object.freeze({ spaceId: raw.spaceId, path })
      : undefined;
  }
  if (rawPartition.kind === 'personal-in-space') {
    if (!hasOnlyKeys(rawPartition, ALLOWED_PERSONAL_PARTITION_KEYS)) return undefined;
    if (!isSafeSpaceId(rawPartition.parentSpaceId)) return undefined;
    return Object.freeze({
      spaceId: raw.spaceId,
      path,
      partition: Object.freeze({
        kind: 'personal-in-space' as const,
        parentSpaceId: rawPartition.parentSpaceId,
      }),
    });
  }
  return undefined;
}

/**
 * Creates a trusted producer that emits only store-owned explicit `task.artifactLinks`
 * from non-deleted tasks after verifying session/partition/lane/seat authority.
 * Never inspects `task.metadata`, `task.subject`, `task.description`, or delegation output.
 */
export function createTaskSpaceArtifactLinkProducer(
  options: TaskSpaceArtifactLinkProducerOptions,
): SpaceArtifactLinkProducer {
  return Object.freeze({
    id: 'po-task',
    kind: 'task' as const,
    list(query: SpaceArtifactLinkQuery): readonly ExplicitTaskSpaceArtifactLink[] {
      if (options.isActive && !options.isActive()) return [];
      if (!query || query.signal.aborted || !query.authority) return [];
      if (query.linkKind && query.linkKind !== 'task') return [];

      const audience = resolveAuthorizedAudience(options.getSourceContext(), query.authority);
      if (!audience) return [];

      const doc = options.getDocument();
      if (!doc || !Array.isArray(doc.tasks)) return [];

      const maxItems =
        query.maxItems !== undefined && Number.isFinite(query.maxItems)
          ? Math.max(0, Math.floor(query.maxItems))
          : undefined;
      if (maxItems === 0) return [];

      const links: ExplicitTaskSpaceArtifactLink[] = [];
      for (const task of doc.tasks) {
        if (query.signal.aborted || (options.isActive && !options.isActive())) return [];
        if (task.status === 'deleted') continue;
        const taskId = String(task.id);
        if (query.linkId && taskId !== query.linkId) continue;

        const stored = task.artifactLinks;
        if (!Array.isArray(stored) || stored.length === 0) continue;

        for (const raw of stored) {
          const parsed = parseTaskArtifactLink(raw);
          if (!parsed) continue;
          if (query.spaceId && parsed.spaceId !== query.spaceId) continue;

          links.push(
            Object.freeze({
              kind: 'task' as const,
              id: taskId,
              spaceId: parsed.spaceId,
              path: parsed.path,
              ...(parsed.partition?.kind === 'personal-in-space' ? { partition: parsed.partition } : {}),
            }),
          );
          if (maxItems !== undefined && links.length >= maxItems) {
            return Object.freeze(links);
          }
        }
      }

      return Object.freeze(links);
    },
  });
}

export function mountTaskSpaceArtifactLinks(
  scope: { follow<T>(contract: unknown, fn: (service: T) => (() => void) | void): () => void },
  options: TaskSpaceArtifactLinkProducerOptions,
): () => void {
  const producer = createTaskSpaceArtifactLinkProducer(options);
  return scope.follow<SpaceArtifactLinkRegistry>(SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT, (registry) => {
    const registration = registry.register(producer);
    return () => registration.dispose();
  });
}
