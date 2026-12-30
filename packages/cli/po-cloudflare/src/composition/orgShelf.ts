import type { R2Mutations } from './r2FileStore';
import { r2Id, r2Path } from './r2Keys';
import type { StorageChange } from './storageLedger';

function checkKey(key: string, prefixes: readonly string[]) {
  const prefix = prefixes.find((p) => p.endsWith('/') && key.startsWith(p));
  if (!prefix) throw new Error('Outside org storage prefix');
  // Empty directories have a trailing slash, but the mount itself isn't an object.
  r2Path(key.slice(prefix.length).replace(/[/]$/, ''));
}

/** The receiving DO selects every allowed prefix from its own tenant and layout. */
export function orgShelfController(mutations: R2Mutations, prefix: string | readonly string[]) {
  const prefixes = typeof prefix === 'string' ? [prefix] : prefix;
  function check(key: string, peer?: string) {
    checkKey(key, prefixes);
    if (peer !== undefined) checkKey(peer, prefixes);
  }
  return {
    async hidden(key: string) {
      check(key);
      return mutations.hidden(key);
    },
    async delete(key: string, expectedVersion?: string, peer?: string) {
      check(key, peer);
      return mutations.delete(key, expectedVersion, peer);
    },
    async put(key: string, body: ReadableStream<Uint8Array>, size: number, options?: R2PutOptions, peer?: string) {
      check(key, peer);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid R2 stream size');
      // RPC transfers the stream but R2 needs its exact byte length on this side.
      const fixed = new FixedLengthStream(size);
      const stop = new AbortController();
      const pump = body.pipeTo(fixed.writable, { signal: stop.signal });
      const drained = Promise.allSettled([pump]);
      try {
        const result = await mutations.put(key, fixed.readable, size, options, peer);
        if (!result) return null;
        await pump;
        // Do not send native R2Object methods or checksums over RPC.
        const { version, etag, uploaded, customMetadata } = result;
        return { key, version, etag, size: result.size, uploaded, customMetadata };
      } finally {
        stop.abort();
        if (!fixed.readable.locked) await fixed.readable.cancel().catch(() => {});
        await drained;
      }
    },
  };
}

type Shelf = ReturnType<typeof orgShelfController>;
export interface OrgShelfRpc {
  orgShelfPut(org: string, ...args: Parameters<Shelf['put']>): ReturnType<Shelf['put']>;
  orgShelfDelete(org: string, ...args: Parameters<Shelf['delete']>): ReturnType<Shelf['delete']>;
  orgShelfHidden(org: string, key: string): Promise<boolean>;
}

export function orgShelfMutations(rpc: OrgShelfRpc, org: string): R2Mutations {
  return {
    hidden: (key) => rpc.orgShelfHidden(org, key),
    async delete(key, version, peer) {
      await rpc.orgShelfDelete(org, key, version, peer);
    },
    async put(key, value, size, options, peer) {
      const body = value instanceof ReadableStream ? value : new Response(value ?? '').body!;
      return rpc.orgShelfPut(org, key, body, size, options, peer);
    },
  };
}

/** A session writer can only report changes below its own artifact folder. */
export async function orgStorageApply(
  ledger: { apply(writer: string, sequence: number, changes: readonly StorageChange[]): Promise<boolean> },
  sessionsPrefix: string,
  writerId: string,
  sequence: number,
  changes: readonly StorageChange[],
) {
  const [first, , session] = writerId.slice(sessionsPrefix.length).split('/');
  const suffix = sessionsPrefix.startsWith('v2/')
    ? r2Id(first) + '/sessions/' + r2Id(session) + '/artifacts/'
    : r2Id(first) + '/';
  if (writerId !== sessionsPrefix + suffix) throw new Error('Invalid session storage writer');
  for (const change of changes) checkKey(change.key, [writerId]);
  return ledger.apply(writerId, sequence, changes);
}
