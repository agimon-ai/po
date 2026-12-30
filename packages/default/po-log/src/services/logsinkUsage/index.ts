import type { PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  compareUsageItems,
  memberTotals,
  type LogQueryInputs,
  type LogQueryResults,
} from '@agimon-ai/po-logsink/queryContracts';

type UsageItemType = 'tool' | 'codemode' | 'skill';
type UsageSort = 'calls' | 'sessions' | 'failures' | 'last-used' | 'name' | 'type' | 'package';
type UsageOrder = 'asc' | 'desc';
type UsageItem = LogQueryResults['usage']['items'][number];

const DEFAULT_USAGE_LIMIT = 100;

export interface UsageInventoryItem {
  readonly type: UsageItemType;
  readonly name: string;
  readonly package: string;
  readonly active: boolean;
}

export interface UsageInventorySnapshot {
  readonly ready: boolean;
  readonly items: readonly UsageInventoryItem[];
}

function normalizeList(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).map((item) => item.trim()).filter(Boolean);
}

/**
 * Collect the session's live inventory of tools, skills, and callable code-mode methods.
 * Returns only structured identifiers and ownership metadata; never reads payloads or bodies.
 */
export function collectUsageInventory(
  agent: Pick<PoHeadlessHostService, 'inspectCapabilities'>,
  codemode?: Pick<PoCodemodeService, 'entries' | 'membersOf'>,
): UsageInventorySnapshot {
  const snapshot = agent.inspectCapabilities();
  const byId = new Map<string, UsageInventoryItem>();
  const add = (item: UsageInventoryItem): void => {
    const id = `${item.type}:${item.name}`;
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, item);
      return;
    }
    if (!existing.active && item.active) {
      byId.set(id, item);
    }
  };

  if (snapshot.ready) {
    for (const capability of snapshot.capabilities) {
      add({
        type: capability.kind,
        name: capability.name,
        package: capability.source,
        active: capability.active,
      });
    }
  }

  for (const entry of codemode?.entries?.() ?? []) {
    for (const member of entry.members ?? codemode?.membersOf?.(entry) ?? []) {
      if (!member.callable) continue;
      add({
        type: 'codemode',
        name: `${entry.name}.${member.path}`,
        package: entry.source,
        active: true,
      });
    }
  }

  return {
    ready: snapshot.ready,
    items: [...byId.values()],
  };
}

// Standalone observations have no package. Only these live identities can match.
export function usagePackageTargets(input: LogQueryInputs['usage'], inventory?: UsageInventorySnapshot) {
  const packages = normalizeList(input.package);
  if (!packages.length) return;
  const types = normalizeList(input.type);
  const matches = (inventory?.items ?? []).filter(
    (item) => packages.includes(item.package) && (!types.length || types.includes(item.type)),
  );
  return {
    ids: new Set(matches.map((item) => item.type + ':' + item.name)),
    types: [...new Set(matches.map((item) => item.type))],
  };
}

export interface JoinUsageOptions {
  readonly input: LogQueryInputs['usage'];
  readonly observed?: LogQueryResults['usage'];
  readonly observedItems?: readonly UsageItem[];
  readonly observedTruncated?: boolean;
  readonly databaseMissing?: boolean;
  readonly inventory?: UsageInventorySnapshot;
}

/**
 * Join available inventory with observed usage, distinguishing unknown (null) from zero (0).
 * Filters, stable sorting, totals, and pagination are all applied after the join.
 */
export function joinUsageReport(options: JoinUsageOptions): LogQueryResults['usage'] {
  const { input, observed, inventory, databaseMissing = false, observedTruncated = false } = options;
  const typeList = normalizeList(input.type) as UsageItemType[];
  const typeFilter = typeList.length > 0 ? new Set<UsageItemType>(typeList) : undefined;
  const packageList = normalizeList(input.package);
  const packageFilter = packageList.length > 0 ? new Set<string>(packageList) : undefined;

  const sort: UsageSort = input.sort ?? 'calls';
  const order: UsageOrder = input.order ?? (sort === 'name' || sort === 'type' || sort === 'package' ? 'asc' : 'desc');
  const limit = input.limit ?? DEFAULT_USAGE_LIMIT;
  const offset = input.offset ?? 0;

  const databaseAvailable = !databaseMissing && observed !== undefined;
  const inventoryAvailable = inventory !== undefined;
  const truncated = Boolean(observedTruncated || observed?.coverage.truncated);
  const observedEvents = observed?.coverage.observedEvents ?? { tool: 0, codemode: 0, skill: 0 };

  const inventoryById = new Map<string, UsageInventoryItem>();
  if (inventory) {
    for (const item of inventory.items) {
      inventoryById.set(`${item.type}:${item.name}`, item);
    }
  }

  const observedById = new Map<string, UsageItem>();
  if (databaseAvailable) {
    const sourceItems = options.observedItems ?? observed.items;
    for (const item of sourceItems) {
      observedById.set(`${item.type}:${item.name}`, item);
    }
  }

  const allIds = new Set<string>([...inventoryById.keys(), ...observedById.keys()]);
  const joined: UsageItem[] = [];

  for (const id of allIds) {
    const inv = inventoryById.get(id);
    const obs = observedById.get(id);
    const type: UsageItemType = inv?.type ?? obs!.type;
    const name: string = inv?.name ?? obs!.name;
    const pkg: string | null = inv?.package ?? obs?.package ?? null;

    if (typeFilter && !typeFilter.has(type)) continue;
    if (packageFilter && (pkg === null || !packageFilter.has(pkg))) continue;

    if (!databaseAvailable) {
      joined.push({
        id,
        type,
        name,
        package: pkg,
        inInventory: inventoryAvailable ? inv !== undefined : null,
        active: inv ? inv.active : null,
        usageStatus: 'unknown',
        calls: null,
        sessions: null,
        failures: null,
        lastUsed: null,
      });
    } else if (obs) {
      joined.push({
        id,
        type,
        name,
        package: pkg,
        inInventory: inventoryAvailable ? inv !== undefined : obs.inInventory,
        active: inv ? inv.active : null,
        usageStatus: 'observed',
        calls: obs.calls,
        sessions: obs.sessions,
        failures: type === 'skill' ? null : obs.failures,
        ...(obs.memberReliability ? { memberReliability: obs.memberReliability } : {}),
        lastUsed: obs.lastUsed,
      });
    } else if (truncated || observedEvents[type] === 0) {
      joined.push({
        id,
        type,
        name,
        package: pkg,
        inInventory: true,
        active: inv!.active,
        usageStatus: 'unknown',
        calls: null,
        sessions: null,
        failures: null,
        lastUsed: null,
      });
    } else {
      joined.push({
        id,
        type,
        name,
        package: pkg,
        inInventory: true,
        active: inv!.active,
        usageStatus: 'observed',
        calls: 0,
        sessions: 0,
        failures: type === 'skill' ? null : 0,
        lastUsed: null,
      });
    }
  }

  joined.sort((a, b) => compareUsageItems(a, b, sort, order));
  const page = joined.slice(offset, offset + limit);
  const hasMore = offset + page.length < joined.length;

  const inventoryItems = joined.filter((item) => item.inInventory === true).length;
  const observedItems = joined.filter((item) => item.usageStatus === 'observed').length;
  const unknownUsageItems = joined.filter((item) => item.usageStatus === 'unknown').length;
  const totalCalls = databaseAvailable ? joined.reduce((sum, item) => sum + (item.calls ?? 0), 0) : null;
  const totalFailures = databaseAvailable ? joined.reduce((sum, item) => sum + (item.failures ?? 0), 0) : null;

  return {
    sort,
    order,
    coverage: {
      databaseAvailable,
      ...(databaseMissing ? { reason: 'missing-database' as const } : {}),
      inventoryAvailable,
      inventoryReady: inventory ? inventory.ready : null,
      observedEvents,
      ...(truncated ? { truncated: true } : {}),
    },
    totals: {
      items: joined.length,
      inventoryItems,
      observedItems,
      unknownUsageItems,
      totalCalls,
      totalFailures,
      ...memberTotals(joined),
    },
    items: page,
    pagination: {
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? offset + limit : null,
    },
  };
}
