import type {
  AuditEntry,
  AuditHistoryQuery,
  AuditHistoryPage,
  AuditResourceRef,
  AuditStore,
  AuditTrailService,
  AuditActorRef,
  CommittedAuditMutation,
} from '@agimon-ai/po-core/serverPlugin';

import { createResourceRegistry } from '../resourceRegistry';

interface TrailOptions {
  sessionId: string;
  store(): AuditStore | undefined;
  actor(input: CommittedAuditMutation): Promise<AuditActorRef>;
  retryDelay(ms: number): Promise<void>;
  warn(operation: string, cause?: unknown): void;
}
interface Position {
  binding: string;
  chain: AuditResourceRef[];
  cursor?: string;
  before?: number;
}
const fileKinds: readonly string[] = ['workspace.file', 'space.file', 'artifact.file', 'host.artifact'];
const trackedFile = (ref: AuditResourceRef) => fileKinds.includes(ref.kind);
const sameResource = (a: AuditResourceRef, b: AuditResourceRef) =>
  a.kind === b.kind && a.scope === b.scope && a.id === b.id;
const partition = (ref: AuditResourceRef) => (ref.kind === 'workspace.file' ? 'workspace' : ref.kind) + ':' + ref.scope;

/** Session-local cursor handles never disclose the storage cursor or a historical path. */
export function createAuditTrail(options: TrailOptions) {
  const { registry, canonical, readable } = createResourceRegistry();
  const positions = new Map<string, Position>();
  let degraded = false;
  function warn(operation: string, cause?: unknown) {
    if (!degraded) {
      degraded = true;
      options.warn(operation, cause);
    }
  }
  async function record(input: CommittedAuditMutation) {
    const occurredAt = Date.now();
    const actor = await options.actor(input);
    const resource = await canonical(input.resource);
    if (!resource || (!trackedFile(resource) && resource.kind !== 'calendar.event')) return;
    const previousResource =
      input.previousResource && (input.action === 'move' || input.action === 'copy')
        ? await canonical(input.previousResource)
        : undefined;
    const entryId = crypto.randomUUID();
    const mutation = {
      entryId,
      partition: partition(resource),
      mutationKey: input.mutationKey ?? entryId,
      resource,
      previousResource,
      actor,
      occurredAt,
      action: input.action,
      producer: input.producer,
      revisionRef: input.revisionRef,
      turnRef: input.turnRef,
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const store = options.store();
        if (!store) throw new Error('Audit store unavailable');
        await store.append(mutation);
        return;
      } catch (error) {
        if (attempt === 2) {
          warn('append', error);
          return;
        }
        await options.retryDelay(20 * (attempt + 1));
      }
    }
  }
  async function history(query: AuditHistoryQuery): Promise<AuditHistoryPage> {
    const empty = { entries: [] };
    const root = await canonical(query.resource, true).catch(() => undefined);
    if (!root) return empty;
    const binding = JSON.stringify([
      root.kind,
      root.scope,
      root.id,
      query.includeLineage !== false,
      !!query.excludeSelf,
    ]);
    const saved = query.cursor === undefined ? { binding, chain: [root] } : positions.get(query.cursor);
    if (!saved || saved.binding !== binding) return empty;
    const pos: Position = { ...saved, chain: [...saved.chain] };
    for (const step of pos.chain.slice(1)) if (!(await readable(step))) return empty;
    const limit = Math.min(50, Math.max(1, Math.trunc(query.limit ?? 10) || 10));
    const entries: AuditEntry[] = [];
    const store = options.store();
    if (!store) return { entries, degraded: true };
    let more = true;
    for (let page = 0; more && entries.length < limit && page < 32; page++) {
      const resource = pos.chain[pos.chain.length - 1]!;
      const batch = await store.history({
        partition: partition(resource),
        resource,
        limit: limit - entries.length,
        cursor: pos.cursor,
      });
      if (batch.degraded) warn('degraded history batch');
      pos.cursor = batch.cursor;
      more = !!batch.cursor;
      for (const row of batch.entries) {
        if (!sameResource(row.resource, resource) || (pos.before !== undefined && row.occurredAt > pos.before))
          continue;
        const { previousResource, ...entry } = row;
        const visible = previousResource && (await readable(previousResource)) ? previousResource : undefined;
        if (!(query.excludeSelf && entry.actor.kind === 'assistant' && entry.actor.sessionId === options.sessionId))
          entries.push(visible ? { ...entry, previousResource: visible } : entry);
        if (row.action === 'move') {
          more =
            !!visible &&
            query.includeLineage !== false &&
            pos.chain.length <= 10 &&
            !pos.chain.some((step) => sameResource(step, visible));
          if (more && visible) {
            pos.chain.push(visible);
            pos.before = row.occurredAt;
            pos.cursor = undefined;
          }
          break;
        }
        if (row.action === 'create' || row.action === 'copy' || row.action === 'delete') {
          more = false;
          break;
        }
      }
    }
    for (const ref of pos.chain) if (!(await readable(ref))) return empty;
    const cursor = more ? crypto.randomUUID() : undefined;
    if (cursor) {
      if (positions.size >= 256) positions.delete(positions.keys().next().value!);
      positions.set(cursor, pos);
    }
    return { entries, ...(cursor ? { cursor } : {}), ...(degraded ? { degraded: true } : {}) };
  }
  const trail: AuditTrailService = {
    async recordCommitted(input) {
      try {
        await record(input);
      } catch (error) {
        warn('recordCommitted', error);
      }
    },
    async recent(input) {
      const empty = { entries: [] };
      const store = options.store();
      if (!store?.recent) return empty;
      const resource = await canonical(input, true).catch(() => undefined);
      if (!resource || !trackedFile(resource)) return empty;
      const page = await store.recent({ partition: partition(resource), resource, limit: 10 });
      const entries = page.entries.filter(
        (entry) =>
          sameResource(entry.resource, resource) &&
          !(entry.actor.kind === 'assistant' && entry.actor.sessionId === options.sessionId),
      );
      return entries.length && (await readable(resource)) ? { entries } : empty;
    },
    async history(query) {
      try {
        return await history(query);
      } catch (error) {
        warn('history', error);
        return { entries: [], degraded: true };
      }
    },
  };
  return { registry, trail };
}
