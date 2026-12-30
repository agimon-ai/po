import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';

import { sha256Hex } from '../authority';
import type { ObjectiveReceipt, ObjectiveReceiptIndex } from './type';

/** Persisted journal custom entry type. Must never change for storage compatibility. */
export const OBJECTIVE_JOURNAL_TYPE = 'po-network/objective-v1';

function hexToBase64Url(hex: string): string {
  let binary = '';
  for (let i = 0; i < hex.length; i += 2) {
    binary += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export function sha256(value: string, encoding: 'hex' | 'base64url'): string {
  const hex = sha256Hex(value);
  return encoding === 'hex' ? hex : hexToBase64Url(hex);
}

/** Persisted profile digest. Must never change for storage compatibility. */
export function objectiveProfileDigest(
  workspaceId: string,
  sessionId: string,
  profileName: string | undefined,
): string {
  return sha256(JSON.stringify([OBJECTIVE_JOURNAL_TYPE, workspaceId, sessionId, profileName]), 'base64url');
}

interface StoredJournalEntry {
  profile?: unknown;
  receipt?: ObjectiveReceipt;
}

interface HydratedBucket {
  readonly conversationId: string;
  readonly profile: string;
  readonly receipts: ObjectiveReceipt[];
  readonly byId: Set<string>;
}

interface InflightHydration {
  readonly conversationId: string;
  readonly profile: string;
  readonly generation: number;
  readonly promise: Promise<readonly ObjectiveReceipt[]>;
}

/**
 * Per-session in-memory receipt index hydrated once per (conversationId, profile)
 * from the `po-network/objective-v1` journal and updated incrementally on `record()`.
 * Shared by objective evaluation and the space artifact link producer so neither
 * performs repeated unbounded `entriesNewestFirst` scans.
 */
export function createObjectiveReceiptIndex(): ObjectiveReceiptIndex {
  let bucket: HydratedBucket | undefined;
  let inflight: InflightHydration | undefined;
  let generation = 0;

  async function hydrate(
    session: PoHeadlessSession,
    conversationId: string,
    profile: string,
    hydrateGeneration: number,
  ): Promise<readonly ObjectiveReceipt[]> {
    const receipts: ObjectiveReceipt[] = [];
    const byId = new Set<string>();

    if (session.entriesNewestFirst) {
      for await (const entry of session.entriesNewestFirst({ type: 'custom', customType: OBJECTIVE_JOURNAL_TYPE })) {
        const data = entry.data as StoredJournalEntry | undefined;
        if (!data?.receipt || data.profile !== profile) continue;
        const receiptId = data.receipt.receiptId;
        if (typeof receiptId === 'string' && byId.has(receiptId)) continue;
        if (typeof receiptId === 'string') byId.add(receiptId);
        receipts.push(structuredClone(data.receipt));
      }
    }

    if (generation === hydrateGeneration) {
      bucket = { conversationId, profile, receipts, byId };
    }
    return receipts;
  }

  return {
    async read(
      session: PoHeadlessSession,
      conversationId: string,
      profile: string,
    ): Promise<readonly ObjectiveReceipt[]> {
      if (bucket && bucket.conversationId === conversationId && bucket.profile === profile) {
        return bucket.receipts;
      }
      if (
        inflight &&
        inflight.conversationId === conversationId &&
        inflight.profile === profile &&
        inflight.generation === generation
      ) {
        return inflight.promise;
      }

      const hydrateGeneration = generation;
      const promise = hydrate(session, conversationId, profile, hydrateGeneration).finally(() => {
        if (inflight?.promise === promise) {
          inflight = undefined;
        }
      });
      inflight = { conversationId, profile, generation: hydrateGeneration, promise };
      return promise;
    },

    append(conversationId: string, profile: string, receipt: ObjectiveReceipt): void {
      if (!bucket || bucket.conversationId !== conversationId || bucket.profile !== profile) {
        generation += 1;
        bucket = undefined;
        inflight = undefined;
        return;
      }
      if (bucket.byId.has(receipt.receiptId)) return;
      bucket.byId.add(receipt.receiptId);
      bucket.receipts.unshift(structuredClone(receipt));
    },

    invalidate(): void {
      generation += 1;
      bucket = undefined;
      inflight = undefined;
    },
  };
}
