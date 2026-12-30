import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { UnsupportedSchemaError } from '@agimon-ai/po-contract/db';
import { createNodeSessionStorage } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { createRequestReceipts } from '../src/exports/history';

const FINGERPRINT_LENGTH = 64;
const EXPECTED_RESERVATION = 'Expected a fresh test reservation.';
const request = {
  namespace: 'voice.admission',
  activationId: 'activation-1',
  requestId: 'provider-request-1',
  fingerprint: 'a'.repeat(FINGERPRINT_LENGTH),
  destination: 'host-a/session-a/incarnation-1',
  transactionId: 'route-generation-1',
};

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-voice-receipts-'));
  try {
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('native request receipt history', () => {
  it('starts empty beside receipts from a Po too old to read, and keeps other failures visible', () =>
    withDirectory(async (root) => {
      const fails = (error: Error) => ({ open: async () => Promise.reject(error) }) as never;
      const fallback = () => createNodeSessionStorage({ sessionsRoot: path.join(root, 'next') });
      const old = new Error('open failed', { cause: new UnsupportedSchemaError({ message: 'old', version: 1 }) });
      const receipts = createRequestReceipts({ storage: fails(old), fallback: fallback() });
      try {
        expect(await receipts.receipts.reserve(request)).toMatchObject({ kind: 'reserved' });
      } finally {
        await receipts.close();
      }
      const broken = createRequestReceipts({ storage: fails(new Error('disk full')), fallback: fallback() });
      await expect(broken.receipts.reserve(request)).rejects.toThrow('disk full');
      await broken.close();
    }));
  it('atomically reserves an exact provider ID and persists its tombstone across reopen', () =>
    withDirectory(async (root) => {
      const directory = path.join(root, 'metadata');
      const first = createRequestReceipts({ storage: createNodeSessionStorage({ sessionsRoot: directory }) });
      try {
        const count = 16;
        const results = await Promise.all(Array.from({ length: count }, () => first.receipts.reserve(request)));
        const fresh = results.filter((result) => result.kind === 'reserved');
        expect(fresh).toHaveLength(1);
        expect(results.filter((result) => result.kind === 'existing')).toHaveLength(count - 1);
        const token = fresh[0]?.kind === 'reserved' ? fresh[0].token : undefined;
        expect(token).toBeDefined();
        await expect(first.receipts.finish({ ...request, token: 'wrong-token', outcome: 'admitted' })).rejects.toThrow(
          'token does not match',
        );
        const admitted = await first.receipts.finish({ ...request, token: token!, outcome: 'admitted' });
        expect(admitted.outcome).toBe('admitted');
        await expect(first.receipts.finish({ ...request, token: token!, outcome: 'admitted' })).resolves.toEqual(
          admitted,
        );
        await expect(first.receipts.finish({ ...request, token: token!, outcome: 'rejected' })).rejects.toThrow(
          'already been finished',
        );
        expect(await first.receipts.reserve({ ...request, fingerprint: 'b'.repeat(FINGERPRINT_LENGTH) })).toMatchObject(
          {
            kind: 'conflict',
          },
        );
        const file = path.join(directory, 'durable-v1', 'request_receipts.sqlite');
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      } finally {
        await first.close();
      }

      const reopened = createRequestReceipts({ storage: createNodeSessionStorage({ sessionsRoot: directory }) });
      try {
        expect(await reopened.receipts.lookup(request)).toMatchObject({ outcome: 'admitted' });
        expect(await reopened.receipts.reserve(request)).toMatchObject({ kind: 'existing' });
        expect(await reopened.receipts.reserve({ ...request, requestId: 'provider-request-2' })).toMatchObject({
          kind: 'reserved',
        });
      } finally {
        await reopened.close();
      }
    }));

  it('does not equate a fresh wire event or a colliding delimiter with a new provider request', () =>
    withDirectory(async (directory) => {
      const owner = createRequestReceipts({ storage: createNodeSessionStorage({ sessionsRoot: directory }) });
      try {
        for (let index = 0; index < 150; index += 1) {
          const keyed = { ...request, requestId: `provider-${String(index)}` };
          const result = await owner.receipts.reserve(keyed);
          expect(result.kind).toBe('reserved');
          if (result.kind === 'reserved')
            await owner.receipts.finish({ ...keyed, token: result.token, outcome: 'admitted' });
        }
        expect(await owner.receipts.reserve({ ...request, requestId: 'provider-1' })).toMatchObject({
          kind: 'existing',
        });
        const first = { ...request, activationId: 'a/b', requestId: 'c' };
        const second = { ...request, activationId: 'a', requestId: 'b/c' };
        expect((await owner.receipts.reserve(first)).kind).toBe('reserved');
        expect((await owner.receipts.reserve(second)).kind).toBe('reserved');
      } finally {
        await owner.close();
      }
    }));

  it('keeps an unfinished or uncertain reservation non-executable after reopening', () =>
    withDirectory(async (directory) => {
      const first = createRequestReceipts({ storage: createNodeSessionStorage({ sessionsRoot: directory }) });
      try {
        expect((await first.receipts.reserve(request)).kind).toBe('reserved');
      } finally {
        await first.close();
      }
      const second = createRequestReceipts({ storage: createNodeSessionStorage({ sessionsRoot: directory }) });
      try {
        expect(await second.receipts.reserve(request)).toMatchObject({
          kind: 'existing',
          receipt: { outcome: 'reserved' },
        });
        const newRequest = { ...request, requestId: 'provider-uncertain' };
        const fresh = await second.receipts.reserve(newRequest);
        if (fresh.kind !== 'reserved') throw new Error(EXPECTED_RESERVATION);
        await second.receipts.finish({ ...newRequest, token: fresh.token, outcome: 'uncertain' });
        expect(await second.receipts.reserve(newRequest)).toMatchObject({
          kind: 'existing',
          receipt: { outcome: 'uncertain' },
        });
      } finally {
        await second.close();
      }
    }));

  it('prunes the oldest finished receipts past the cap before any unfinished reservation', () =>
    withDirectory(async (directory) => {
      const owner = createRequestReceipts({
        storage: createNodeSessionStorage({ sessionsRoot: directory }),
        maxReceipts: 3,
      });
      try {
        const key = (id: string) => ({ ...request, requestId: id });
        expect((await owner.receipts.reserve(key('pending'))).kind).toBe('reserved');
        for (const id of ['a', 'b', 'c', 'd']) {
          const result = await owner.receipts.reserve(key(id));
          if (result.kind !== 'reserved') throw new Error(EXPECTED_RESERVATION);
          await owner.receipts.finish({ ...key(id), token: result.token, outcome: 'admitted' });
        }
        expect(await owner.receipts.lookup(key('pending'))).toMatchObject({ outcome: 'reserved' });
        expect(await owner.receipts.lookup(key('a'))).toBeUndefined();
        expect(await owner.receipts.lookup(key('b'))).toBeUndefined();
        expect(await owner.receipts.lookup(key('d'))).toMatchObject({ outcome: 'admitted' });
      } finally {
        await owner.close();
      }
    }));

  it('prunes the oldest stale reservations once no finished receipt is left', () =>
    withDirectory(async (directory) => {
      const owner = createRequestReceipts({
        storage: createNodeSessionStorage({ sessionsRoot: directory }),
        maxReceipts: 3,
      });
      try {
        const key = (id: string) => ({ ...request, requestId: id });
        for (const id of ['a', 'b', 'c', 'd', 'e']) {
          expect((await owner.receipts.reserve(key(id))).kind).toBe('reserved');
        }
        expect(await owner.receipts.lookup(key('a'))).toBeUndefined();
        expect(await owner.receipts.lookup(key('b'))).toBeUndefined();
        for (const id of ['c', 'd', 'e']) {
          expect(await owner.receipts.lookup(key(id))).toMatchObject({ outcome: 'reserved' });
        }
      } finally {
        await owner.close();
      }
    }));
  it('fails closed when it cannot persist, and rejects calls after shutdown', () =>
    withDirectory(async (root) => {
      const blocked = path.join(root, 'file-instead-of-directory');
      await fs.writeFile(blocked, 'not a directory');
      const owner = createRequestReceipts({ storage: createNodeSessionStorage({ sessionsRoot: blocked }) });
      await expect(owner.receipts.reserve(request)).rejects.toThrow();
      await owner.close();
      await expect(owner.receipts.lookup(request)).rejects.toThrow('closed');
    }));
});
