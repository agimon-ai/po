import { createSession, type Session } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { UnsupportedSchemaError } from '@agimon-ai/po-contract/db';
import type {
  PoRequestReceipt,
  PoRequestReceiptKey,
  PoRequestReceiptReservation,
  PoRequestReceipts,
} from '@agimon-ai/po-core/packageApi';
import type { PoSessionStorage, PoSessionStorageService } from '@agimon-ai/po-persist';

import { ReceiptsDoc } from './docs';

const RECEIPTS_SESSION_ID = 'request_receipts';
const FINGERPRINT = /^[a-f0-9]{64}$/u;
const NAMESPACE = /^[a-z][a-z0-9.-]*$/u;
// ponytail: oldest receipts are dropped past this cap (the whole map is one doc rewritten per commit), so a
// retry older than ~1k sends can duplicate. Upgrade: a doc family keyed by address.
const MAX_RECEIPTS = 1024;
const MAX_ID_LENGTH = 256;
const MAX_TOKEN_LENGTH = 128;
const MAX_DESTINATION_LENGTH = 512;
const STORAGE_VERSION = 1;
const RESERVED = 'reserved';
const CORRUPT_STORAGE = 'Request receipt storage is corrupt.';
const CLOSED_STORAGE = 'Request receipt storage is closed.';

type TerminalOutcome = Exclude<PoRequestReceipt['outcome'], typeof RESERVED>;
const TERMINAL_OUTCOMES: readonly TerminalOutcome[] = ['admitted', 'rejected', 'uncertain'];
interface StoredReceipt {
  version: typeof STORAGE_VERSION;
  receipt: PoRequestReceipt;
  token: string;
}

function bounded(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum;
}

function address(key: PoRequestReceiptKey): string {
  if (
    !bounded(key.namespace, 64) ||
    !NAMESPACE.test(key.namespace) ||
    !bounded(key.activationId, MAX_ID_LENGTH) ||
    !bounded(key.requestId, MAX_ID_LENGTH)
  )
    throw new Error('Invalid request receipt address.');
  // JSON tuple encoding retains exact arbitrary provider IDs, including separators.
  return JSON.stringify([key.namespace, key.activationId, key.requestId]);
}

function storedReceipt(input: unknown, key: PoRequestReceiptKey): StoredReceipt {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error(CORRUPT_STORAGE);
  const stored = JSON.parse(JSON.stringify(input)) as Partial<StoredReceipt>;
  const receipt = stored.receipt;
  if (
    stored.version !== STORAGE_VERSION ||
    !bounded(stored.token, MAX_TOKEN_LENGTH) ||
    typeof receipt !== 'object' ||
    receipt === null ||
    receipt.namespace !== key.namespace ||
    receipt.activationId !== key.activationId ||
    receipt.requestId !== key.requestId ||
    !bounded(receipt.destination, MAX_DESTINATION_LENGTH) ||
    !bounded(receipt.transactionId, MAX_ID_LENGTH) ||
    !FINGERPRINT.test(receipt.fingerprint) ||
    (receipt.outcome !== RESERVED && !TERMINAL_OUTCOMES.includes(receipt.outcome))
  )
    throw new Error(CORRUPT_STORAGE);
  return stored as StoredReceipt;
}

/** Storage hosts may wrap the schema error. */
function tooOld(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (cause instanceof UnsupportedSchemaError) return true;
  return false;
}

/** One metadata history in the injected session storage, independent of any selected agent session. */
export function createRequestReceipts(options: {
  storage: PoSessionStorageService;
  /** Used when an older Po left receipts this version cannot read. They only stop repeats, so starting empty is safe. */
  fallback?: PoSessionStorageService;
  maxReceipts?: number;
}): {
  receipts: PoRequestReceipts;
  close(): Promise<void>;
} {
  let opened: Promise<{ held: PoSessionStorage; session: Session }> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const operations = new Set<Promise<unknown>>();

  const session = async (): Promise<Session> => {
    if (closed) throw new Error(CLOSED_STORAGE);
    const open = (storage: PoSessionStorageService) =>
      storage.open({ sessionId: RECEIPTS_SESSION_ID }, BACKGROUND_CONTEXT);
    opened ??= open(options.storage)
      .catch((error: unknown) => {
        if (!options.fallback || !tooOld(error)) throw error;
        return open(options.fallback);
      })
      .then((held) => ({ held, session: createSession(held.storage) }));
    return (await opened).session;
  };
  const operate = <T>(callback: (session: Session) => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error(CLOSED_STORAGE));
    const operation = session().then(callback);
    operations.add(operation);
    void operation.then(
      () => operations.delete(operation),
      () => operations.delete(operation),
    );
    return operation;
  };

  const receipts: PoRequestReceipts = {
    reserve(request: PoRequestReceiptReservation) {
      const receiptAddress = address(request);
      if (
        !FINGERPRINT.test(request.fingerprint) ||
        !bounded(request.destination, MAX_DESTINATION_LENGTH) ||
        !bounded(request.transactionId, MAX_ID_LENGTH)
      )
        throw new Error('Invalid request receipt reservation.');
      return operate((storage) =>
        storage.commit(async (mutator) => {
          const doc = await mutator.doc(ReceiptsDoc);
          const existing = doc.receipts[receiptAddress];
          if (existing !== undefined) {
            const prior = storedReceipt(existing, request).receipt;
            return prior.fingerprint === request.fingerprint &&
              prior.destination === request.destination &&
              prior.transactionId === request.transactionId
              ? { kind: 'existing' as const, receipt: prior }
              : { kind: 'conflict' as const, receipt: prior };
          }
          const token = crypto.randomUUID();
          const receipt: PoRequestReceipt = {
            namespace: request.namespace,
            activationId: request.activationId,
            requestId: request.requestId,
            fingerprint: request.fingerprint,
            destination: request.destination,
            transactionId: request.transactionId,
            outcome: RESERVED,
          };
          doc.receipts[receiptAddress] = JSON.parse(JSON.stringify({ version: STORAGE_VERSION, receipt, token }));
          // Object keys keep insertion order, so the first keys are the oldest. Finished receipts go first; a
          // reservation nothing finished (a crash mid-send) goes only once those run out, never the new one.
          const older = Object.keys(doc.receipts).filter((key) => key !== receiptAddress);
          const reserved = (key: string) =>
            (doc.receipts[key] as unknown as StoredReceipt).receipt?.outcome === RESERVED;
          const excess = Math.max(0, older.length + 1 - (options.maxReceipts ?? MAX_RECEIPTS));
          for (const key of [...older.filter((key) => !reserved(key)), ...older.filter(reserved)].slice(0, excess))
            delete doc.receipts[key];
          return { kind: 'reserved' as const, token };
        }, BACKGROUND_CONTEXT),
      );
    },
    lookup(key: PoRequestReceiptKey) {
      const receiptAddress = address(key);
      return operate(async (storage) => {
        const doc = await storage.snapshot(ReceiptsDoc, BACKGROUND_CONTEXT);
        const existing = doc?.receipts[receiptAddress];
        return existing === undefined ? undefined : storedReceipt(existing, key).receipt;
      });
    },
    finish(request: PoRequestReceiptKey & { token: string; outcome: TerminalOutcome }) {
      const receiptAddress = address(request);
      if (!bounded(request.token, MAX_TOKEN_LENGTH) || !TERMINAL_OUTCOMES.includes(request.outcome))
        throw new Error('Invalid request receipt finish.');
      return operate((storage) =>
        storage.commit(async (mutator) => {
          const doc = await mutator.doc(ReceiptsDoc);
          const existing = doc.receipts[receiptAddress];
          if (existing === undefined) throw new Error('Request receipt reservation does not exist.');
          const prior = storedReceipt(existing, request);
          if (prior.token !== request.token) throw new Error('Request receipt token does not match.');
          if (prior.receipt.outcome === request.outcome) return prior.receipt;
          if (prior.receipt.outcome !== RESERVED) throw new Error('Request receipt has already been finished.');
          const receipt: PoRequestReceipt = { ...prior.receipt, outcome: request.outcome };
          doc.receipts[receiptAddress] = JSON.parse(JSON.stringify({ ...prior, receipt }));
          return receipt;
        }, BACKGROUND_CONTEXT),
      );
    },
  };

  return {
    receipts,
    close() {
      if (closing !== undefined) return closing;
      closed = true;
      closing = (async () => {
        await Promise.allSettled(operations);
        if (opened === undefined) return;
        const storage = await opened.catch(() => undefined);
        if (storage === undefined) return;
        try {
          // Releasing closes the storage and then gives up the session's ownership lease.
          await storage.held.release(BACKGROUND_CONTEXT);
        } catch (error) {
          throw new AggregateError([error], 'Request receipt storage failed to close.');
        }
      })();
      return closing;
    },
  };
}
