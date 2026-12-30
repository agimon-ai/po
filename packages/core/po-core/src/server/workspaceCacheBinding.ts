import {
  type PoWorkspaceCache,
  type PoWorkspaceCacheConfig,
  type PoWorkspaceCacheFactory,
  type PoWorkspaceCacheKey,
  type PoWorkspaceCacheOptions,
  type PoWorkspaceCacheValue,
} from '@agimon-ai/po-contract';

import { PO_WORKSPACE_CACHE_CONTRACT } from '../schemas/hostServiceContracts';
import type { PoPlatform } from '../schemas/platform';
import { defineServiceContract } from '../schemas/serverScope';
import type { PoServerScope } from './serverScope';

const MIN_MAX_OBJECT_BYTES = 1024;
const MIN_IDLE_TTL_DAYS = 1;
const MAX_IDLE_TTL_DAYS = 365;

type OpenWorkspaceCache = NonNullable<PoPlatform['openWorkspaceCache']>;

// Mirror only the read facet of po-config's workspace contract. Session snapshots
// are descendants and must never decide policy for sibling sessions.
interface WorkspaceSettings {
  merged(): Promise<unknown>;
}
export const workspaceCacheSettings = defineServiceContract<WorkspaceSettings>()('po/workspace-config', {
  scope: 'workspace',
  description: 'Read effective saved workspace settings.',
});

/** Extracts validated, allowlisted `cache.workspace` limits from a config snapshot. */
export function extractWorkspaceCacheConfigFromSnapshot(snapshot: unknown): PoWorkspaceCacheConfig | undefined {
  if (typeof snapshot !== 'object' || snapshot === null) return undefined;
  const settings = (snapshot as { readonly settings?: unknown }).settings;
  if (typeof settings !== 'object' || settings === null) return undefined;
  const cache = (settings as { readonly cache?: unknown }).cache;
  if (typeof cache !== 'object' || cache === null) return undefined;
  const raw = (cache as { readonly workspace?: unknown }).workspace;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;

  const candidate = raw as {
    readonly maxBytes?: unknown;
    readonly maxObjectBytes?: unknown;
    readonly idleTtlDays?: unknown;
  };
  const maxBytes =
    typeof candidate.maxBytes === 'number' && Number.isSafeInteger(candidate.maxBytes) && candidate.maxBytes >= 0
      ? candidate.maxBytes
      : undefined;
  let maxObjectBytes =
    typeof candidate.maxObjectBytes === 'number' &&
    Number.isSafeInteger(candidate.maxObjectBytes) &&
    candidate.maxObjectBytes >= MIN_MAX_OBJECT_BYTES
      ? candidate.maxObjectBytes
      : undefined;
  if (maxBytes !== undefined && maxBytes > 0 && maxObjectBytes !== undefined && maxObjectBytes > maxBytes) {
    maxObjectBytes = maxBytes;
  }
  const idleTtlDays =
    typeof candidate.idleTtlDays === 'number' &&
    Number.isSafeInteger(candidate.idleTtlDays) &&
    candidate.idleTtlDays >= MIN_IDLE_TTL_DAYS &&
    candidate.idleTtlDays <= MAX_IDLE_TTL_DAYS
      ? candidate.idleTtlDays
      : undefined;

  if (maxBytes === undefined && maxObjectBytes === undefined && idleTtlDays === undefined) return undefined;
  return {
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(maxObjectBytes === undefined ? {} : { maxObjectBytes }),
    ...(idleTtlDays === undefined ? {} : { idleTtlDays }),
  };
}

async function readPolicy(source: WorkspaceSettings | undefined) {
  if (!source) return undefined;
  try {
    return extractWorkspaceCacheConfigFromSnapshot({ settings: await source.merged() });
  } catch {
    // An unavailable or invalid admitted source cannot authorize persistence.
    return { maxBytes: 0 };
  }
}

/** Reconcile changes to the workspace source without consulting any session. */
export async function bindWorkspaceCache(
  workspace: PoServerScope,
  openWorkspaceCache: OpenWorkspaceCache,
  workspaceId: string,
): Promise<void> {
  let source = workspace.resolve(workspaceCacheSettings);
  const open = async (settings: WorkspaceSettings | undefined) => {
    const config = await readPolicy(settings);
    return openWorkspaceCache(config ? { workspaceId, config } : { workspaceId });
  };
  let activeFactory = await open(source);
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let pending: Promise<void> | undefined;
  // Resolve at use time: workspace packages may be installed after the scope opens.
  async function currentFactory(): Promise<PoWorkspaceCacheFactory> {
    while (!closed) {
      if (pending) {
        await pending;
        continue;
      }
      const next = workspace.resolve(workspaceCacheSettings);
      if (next === source) return activeFactory;
      pending = open(next)
        .then(async (factory) => {
          const previous = activeFactory;
          activeFactory = factory;
          source = next;
          await previous.close();
        })
        .finally(() => {
          pending = undefined;
        });
      await pending;
    }
    throw new Error('Workspace cache is closed.');
  }
  const controller: PoWorkspaceCacheFactory = {
    forCaller(caller, active, own, context) {
      let owner: PoWorkspaceCacheFactory | undefined;
      let projected: PoWorkspaceCache | undefined;
      const resolveHandle = async (): Promise<PoWorkspaceCache> => {
        const factory = await currentFactory();
        if (!projected || owner !== factory) {
          projected = factory.forCaller(caller, active, own, context);
          owner = factory;
        }
        return projected;
      };
      return {
        abiVersion: 1,
        async get(key: PoWorkspaceCacheKey, options?: PoWorkspaceCacheOptions) {
          const handle = await resolveHandle();
          return handle.get(key, options);
        },
        async put(key: PoWorkspaceCacheKey, value: PoWorkspaceCacheValue, options?: PoWorkspaceCacheOptions) {
          const handle = await resolveHandle();
          return handle.put(key, value, options);
        },
        async getOrCompute(
          key: PoWorkspaceCacheKey,
          produce: (signal: AbortSignal) => Promise<PoWorkspaceCacheValue>,
          options?: PoWorkspaceCacheOptions,
        ) {
          const handle = await resolveHandle();
          return handle.getOrCompute(key, produce, options);
        },
        async invalidate(key: PoWorkspaceCacheKey, options?: PoWorkspaceCacheOptions) {
          const handle = await resolveHandle();
          return handle.invalidate(key, options);
        },
      };
    },
    close() {
      if (closePromise !== undefined) return closePromise;
      closed = true;
      closePromise = (pending ?? Promise.resolve()).finally(() => activeFactory.close());
      return closePromise;
    },
  };

  workspace.own(() => controller.close());
  await workspace.bind(PO_WORKSPACE_CACHE_CONTRACT, controller as unknown as PoWorkspaceCache);
}
