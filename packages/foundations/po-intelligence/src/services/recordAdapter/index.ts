import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceContribution,
  type IntelligenceDeltaBatch,
  type IntelligenceLane,
  type IntelligenceReference,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type IntelligenceTimeWindow,
  type TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import { sha256Hex } from '../authority';
import type {
  HostPrivateWakeRecordCallbacks,
  IntelligenceRecordAdapter,
  LegacyWakeRecordInput,
  WakeObjectiveWindowLike,
  WakeRecordAdapterOptions,
  WakeRecordLike,
} from './types';

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_SUMMARY_CHARS = 512;
const REF_NAMESPACE = 'wake-record';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseWindow(value: unknown): WakeObjectiveWindowLike | undefined {
  if (!isPlainRecord(value)) return undefined;
  const { id, start, end } = value;
  if (!isNonEmptyString(id)) return undefined;
  if (typeof start !== 'number' || !Number.isFinite(start)) return undefined;
  if (typeof end !== 'number' || !Number.isFinite(end)) return undefined;
  if (end < start) return undefined;
  return { id, start, end };
}

function parseWakeRecord(value: unknown, fallbackSource: string): WakeRecordLike | undefined {
  if (!isPlainRecord(value)) return undefined;
  const source = isNonEmptyString(value.source) ? value.source : fallbackSource;
  if (!isNonEmptyString(source)) return undefined;
  if (!isNonEmptyString(value.title)) return undefined;
  if (typeof value.covers !== 'boolean') return undefined;

  return {
    source,
    title: value.title,
    covers: value.covers,
    due: typeof value.due === 'boolean' ? value.due : undefined,
    progress: isNonEmptyString(value.progress) ? value.progress : undefined,
    deliveryKey: isNonEmptyString(value.deliveryKey) ? value.deliveryKey : undefined,
    isCurrent: typeof value.isCurrent === 'function' ? (value.isCurrent as () => Promise<boolean>) : undefined,
    delivered: typeof value.delivered === 'function' ? (value.delivered as () => Promise<void>) : undefined,
    objectiveWindow: parseWindow(value.objectiveWindow),
    linkedObjectiveWindow: parseWindow(value.linkedObjectiveWindow),
    waitingObjectiveWindow: parseWindow(value.waitingObjectiveWindow),
    line: isNonEmptyString(value.line) ? value.line : undefined,
    prompt: isNonEmptyString(value.prompt) ? value.prompt : undefined,
    dueAt: typeof value.dueAt === 'number' && Number.isFinite(value.dueAt) ? value.dueAt : undefined,
  };
}

function cloneAudience(audience: IntelligenceAudience | undefined): IntelligenceAudience {
  if (!audience) return { scope: 'personal' };
  return {
    scope: audience.scope,
    ...(isNonEmptyString(audience.partitionKey) ? { partitionKey: audience.partitionKey } : {}),
    ...(isNonEmptyString(audience.workspaceId) ? { workspaceId: audience.workspaceId } : {}),
    ...(isNonEmptyString(audience.seatId) ? { seatId: audience.seatId } : {}),
  };
}

function isOrganizationalContext(audience: IntelligenceAudience, lane: IntelligenceLane | undefined): boolean {
  return lane === 'organizational' || audience.scope === 'workspace' || audience.scope === 'org-seat';
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 3))}...`;
}

function windowIdKey(win: WakeObjectiveWindowLike): string {
  return `${win.id}:${win.start}:${win.end}`;
}

function windowRevision(kind: string, win: WakeObjectiveWindowLike): string {
  return sha256Hex(JSON.stringify([REF_NAMESPACE, kind, win.id, win.start, win.end])).slice(0, 16);
}

function buildOpaqueRecordRef(record: WakeRecordLike, index: number): string {
  const identityMaterial = record.deliveryKey
    ? ['deliveryKey', record.source, record.deliveryKey]
    : [
        'fallback',
        record.source,
        record.objectiveWindow ? windowIdKey(record.objectiveWindow) : '',
        record.linkedObjectiveWindow ? windowIdKey(record.linkedObjectiveWindow) : '',
        record.waitingObjectiveWindow ? windowIdKey(record.waitingObjectiveWindow) : '',
        record.title,
        String(index),
      ];
  return `wake-rec:${sha256Hex(JSON.stringify(identityMaterial)).slice(0, 24)}`;
}

function buildRecordRevision(record: WakeRecordLike, recordRef: string): string {
  return sha256Hex(
    JSON.stringify([
      recordRef,
      record.source,
      record.covers,
      record.due ?? false,
      record.progress ?? '',
      record.dueAt ?? '',
      record.objectiveWindow ? windowIdKey(record.objectiveWindow) : '',
      record.linkedObjectiveWindow ? windowIdKey(record.linkedObjectiveWindow) : '',
      record.waitingObjectiveWindow ? windowIdKey(record.waitingObjectiveWindow) : '',
    ]),
  ).slice(0, 16);
}

function buildSignalState(record: WakeRecordLike): string {
  if (record.waitingObjectiveWindow) return 'waiting';
  if (record.covers) return 'covering';
  if (record.due === true) return 'due';
  return 'standing';
}

function buildSummary(record: WakeRecordLike, state: string, organizational: boolean, maxSummaryChars: number): string {
  if (organizational) {
    // Strip all raw private text (title, line, prompt, progress) in organizational lanes.
    return truncateText(`Standing wake record (${state}) from ${record.source}`, maxSummaryChars);
  }
  const raw = record.line ?? record.title;
  return truncateText(raw, maxSummaryChars);
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return Object.freeze(value);
}

function buildTimeWindow(
  win: WakeObjectiveWindowLike,
  label: 'objective-window' | 'linked-objective-window' | 'waiting-objective-window',
): IntelligenceTimeWindow {
  return {
    startAt: new Date(win.start).toISOString(),
    endAt: new Date(win.end).toISOString(),
    label,
  };
}

function appendWindowMetadata(
  record: WakeRecordLike,
  references: IntelligenceReference[],
  correlationKeys: TypedCorrelationKey[],
): {
  readonly objectiveRef?: IntelligenceReference;
  readonly linkedRef?: IntelligenceReference;
  readonly waitingRef?: IntelligenceReference;
  readonly primaryWindow?: IntelligenceTimeWindow;
} {
  let objectiveRef: IntelligenceReference | undefined;
  let linkedRef: IntelligenceReference | undefined;
  let waitingRef: IntelligenceReference | undefined;
  let primaryWindow: IntelligenceTimeWindow | undefined;

  if (record.objectiveWindow) {
    const wid = windowIdKey(record.objectiveWindow);
    objectiveRef = {
      namespace: REF_NAMESPACE,
      resourceType: 'objective-window',
      resourceId: record.objectiveWindow.id,
      revision: windowRevision('objective-window', record.objectiveWindow),
      windowId: wid,
    };
    references.push(objectiveRef);
    correlationKeys.push({ namespace: REF_NAMESPACE, kind: 'objective-window', value: wid });
    primaryWindow = buildTimeWindow(record.objectiveWindow, 'objective-window');
  }

  if (record.linkedObjectiveWindow) {
    const wid = windowIdKey(record.linkedObjectiveWindow);
    linkedRef = {
      namespace: REF_NAMESPACE,
      resourceType: 'linked-objective-window',
      resourceId: record.linkedObjectiveWindow.id,
      revision: windowRevision('linked-objective-window', record.linkedObjectiveWindow),
      windowId: wid,
    };
    references.push(linkedRef);
    correlationKeys.push({ namespace: REF_NAMESPACE, kind: 'linked-objective-window', value: wid });
    primaryWindow ??= buildTimeWindow(record.linkedObjectiveWindow, 'linked-objective-window');
  }

  if (record.waitingObjectiveWindow) {
    const wid = windowIdKey(record.waitingObjectiveWindow);
    waitingRef = {
      namespace: REF_NAMESPACE,
      resourceType: 'waiting-objective-window',
      resourceId: record.waitingObjectiveWindow.id,
      revision: windowRevision('waiting-objective-window', record.waitingObjectiveWindow),
      windowId: wid,
    };
    references.push(waitingRef);
    correlationKeys.push({ namespace: REF_NAMESPACE, kind: 'waiting-objective-window', value: wid });
    primaryWindow ??= buildTimeWindow(record.waitingObjectiveWindow, 'waiting-objective-window');
  }

  return { objectiveRef, linkedRef, waitingRef, primaryWindow };
}

/**
 * Create a detached wake record adapter whose private callback registry stays
 * strictly inside the host boundary.
 */
export function createWakeRecordAdapter(options: WakeRecordAdapterOptions = {}): IntelligenceRecordAdapter {
  const now = options.now ?? (() => Date.now());
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
  const maxSummaryChars = options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS;

  const privateCallbacks = new Map<string, HostPrivateWakeRecordCallbacks>();

  return {
    adapt(input: LegacyWakeRecordInput): IntelligenceDeltaBatch {
      const observedAtMs =
        typeof input.observedAt === 'number' && Number.isFinite(input.observedAt) ? input.observedAt : now();
      const observedAtIso = new Date(observedAtMs).toISOString();
      const ttlMs =
        typeof input.defaultTtlMs === 'number' && Number.isFinite(input.defaultTtlMs) && input.defaultTtlMs > 0
          ? input.defaultTtlMs
          : defaultTtlMs;
      const baseAudience = cloneAudience(input.audience);
      const organizational = isOrganizationalContext(baseAudience, input.lane);

      const items: IntelligenceContribution[] = [];

      for (let i = 0; i < input.records.length; i++) {
        const record = parseWakeRecord(input.records[i], input.source);
        if (!record) continue;

        const recordRef = buildOpaqueRecordRef(record, i);
        const revision = buildRecordRevision(record, recordRef);

        // Keep callbacks strictly in the host-private map, never on emitted evidence.
        privateCallbacks.set(recordRef, {
          source: record.source,
          ...(record.isCurrent ? { isCurrent: record.isCurrent } : {}),
          ...(record.delivered ? { delivered: record.delivered } : {}),
        });

        const recordReference: IntelligenceReference = {
          namespace: REF_NAMESPACE,
          resourceType: 'record',
          resourceId: recordRef,
          revision,
        };
        const references: IntelligenceReference[] = [recordReference];
        const correlationKeys: TypedCorrelationKey[] = [];

        const { objectiveRef, linkedRef, waitingRef, primaryWindow } = appendWindowMetadata(
          record,
          references,
          correlationKeys,
        );

        const expiryCandidates = [
          record.dueAt,
          record.waitingObjectiveWindow?.end,
          record.objectiveWindow?.end,
          record.linkedObjectiveWindow?.end,
        ].filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms > observedAtMs);
        const expiresAtMs = expiryCandidates.length > 0 ? Math.min(...expiryCandidates) : observedAtMs + ttlMs;
        const expiresAtIso = new Date(expiresAtMs).toISOString();

        const state = buildSignalState(record);
        const signal: IntelligenceSignal = {
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: `signal:${recordRef}`,
          revision,
          observedAt: observedAtIso,
          expiresAt: expiresAtIso,
          audience: cloneAudience(baseAudience),
          references: references.map((ref) => ({ ...ref })),
          ...(correlationKeys.length > 0 ? { correlationKeys: correlationKeys.map((k) => ({ ...k })) } : {}),
          kind: 'signal',
          signalType: REF_NAMESPACE,
          state,
          summary: buildSummary(record, state, organizational, maxSummaryChars),
          ...(primaryWindow ? { window: { ...primaryWindow } } : {}),
        };
        items.push(signal);

        if (waitingRef && record.waitingObjectiveWindow) {
          const targetRefs: IntelligenceReference[] = [{ ...waitingRef }];
          if (objectiveRef) targetRefs.push({ ...objectiveRef });
          if (linkedRef) targetRefs.push({ ...linkedRef });
          const waitingSuppression: IntelligenceSuppression = {
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: `suppression:waiting:${recordRef}`,
            revision,
            observedAt: observedAtIso,
            expiresAt: expiresAtIso,
            audience: cloneAudience(baseAudience),
            references: [{ ...recordReference }, { ...waitingRef }],
            correlationKeys: [
              {
                namespace: REF_NAMESPACE,
                kind: 'waiting-objective-window',
                value: windowIdKey(record.waitingObjectiveWindow),
              },
            ],
            kind: 'suppression',
            targetRefs,
            reason: 'waiting-on-dependency',
            until: new Date(record.waitingObjectiveWindow.end).toISOString(),
            invalidatedBy: [{ ...recordReference }],
          };
          items.push(waitingSuppression);
        } else if (record.covers) {
          const targetRefs: IntelligenceReference[] = [{ ...recordReference }];
          if (objectiveRef) targetRefs.push({ ...objectiveRef });
          if (linkedRef) targetRefs.push({ ...linkedRef });
          const coveringSuppression: IntelligenceSuppression = {
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: `suppression:covering:${recordRef}`,
            revision,
            observedAt: observedAtIso,
            expiresAt: expiresAtIso,
            audience: cloneAudience(baseAudience),
            references: [{ ...recordReference }],
            ...(correlationKeys.length > 0 ? { correlationKeys: correlationKeys.map((k) => ({ ...k })) } : {}),
            kind: 'suppression',
            targetRefs,
            reason: 'already-in-progress',
            until: expiresAtIso,
            invalidatedBy: [{ ...recordReference }],
          };
          items.push(coveringSuppression);
        }
      }

      return deepFreeze({ items });
    },

    async isCurrent(recordRef: string): Promise<boolean> {
      const entry = privateCallbacks.get(recordRef);
      if (!entry) return false;
      if (!entry.isCurrent) return true;
      return Boolean(await entry.isCurrent());
    },

    async markDelivered(recordRef: string): Promise<boolean> {
      const entry = privateCallbacks.get(recordRef);
      if (!entry || !entry.delivered) return false;
      await entry.delivered();
      return true;
    },

    hasPrivateCallbacks(recordRef: string): boolean {
      const entry = privateCallbacks.get(recordRef);
      return Boolean(entry && (entry.isCurrent || entry.delivered));
    },

    release(recordRef: string): void {
      privateCallbacks.delete(recordRef);
    },

    clear(): void {
      privateCallbacks.clear();
    },

    get privateRefCount(): number {
      return privateCallbacks.size;
    },
  };
}

export type {
  HostPrivateWakeRecordCallbacks,
  IntelligenceRecordAdapter,
  LegacyWakeRecordInput,
  WakeObjectiveWindowLike,
  WakeRecordAdapterOptions,
  WakeRecordLike,
} from './types';
