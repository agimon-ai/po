import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import { type DoFileStore, needsSpill, writeFileEntry } from './doFileSystem';
import { durableObjectPath } from './durableObjectPath';
import type { SessionBlobs } from './sessionBlobs';
import type { TransferEndpoint } from './transferAdapter';
import type { TransferOp } from './transferOps';

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export function doFileTransfer(store: DoFileStore, blobs?: SessionBlobs): TransferEndpoint {
  const authority = 'do_fs:' + store.id;
  const { storage } = store;
  const { sql } = storage;
  function check(key: string, owner: string) {
    if (owner !== authority || !key.startsWith('/') || durableObjectPath.resolve(key) !== key || store.inBundle(key))
      throw new Error('Invalid DO transfer target');
  }
  function source(op: TransferOp) {
    check(op.srcKey, op.srcAuthority);
    if (op.srcStoreKind !== 'do_fs' || !Number.isSafeInteger(op.srcMutationGen)) throw new Error('Invalid DO pin');
  }
  return {
    authority,
    async pin(key) {
      check(key, authority);
      const [row] = sql.exec('SELECT kind,file_rev,size,sha256,content FROM po_fs_entries WHERE path=?', key).toArray();
      if (!row) return null;
      if (row.kind !== 'file') throw new Error('Cannot transfer directory');
      const srcSha256 = row.content == null ? row.sha256 : await digest(new Uint8Array(row.content as ArrayBuffer));
      if (typeof srcSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(srcSha256))
        throw new Error('Missing DO transfer digest');
      return {
        srcStoreKind: 'do_fs',
        srcMutationGen: Number(row.file_rev),
        srcSize: Number(row.size),
        srcVersion: null,
        srcEtag: null,
        srcSha256,
      };
    },
    async openPinned(op) {
      source(op);
      const [row] = sql
        .exec(
          "SELECT content,blob_id FROM po_fs_entries WHERE path=? AND kind='file' AND file_rev=? AND size=?",
          op.srcKey,
          op.srcMutationGen,
          op.srcSize,
        )
        .toArray();
      if (!row) throw new Error('Stale DO transfer pin');
      if (typeof row.blob_id === 'string') {
        const object = await blobs?.access.bucket.get(blobs.key(row.blob_id));
        if (!object) throw new Error('Missing workspace blob');
        return object.body;
      }
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(row.content as ArrayBuffer));
          controller.close();
        },
      });
    },
    async publishExclusive(op, stream) {
      const { dstKey: key, srcSize: size, srcSha256: sha256 } = op;
      check(key, op.dstAuthority);
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > store.maxFileBytes() ||
        !sha256 ||
        !/^[a-f0-9]{64}$/.test(sha256)
      )
        throw new Error('Invalid transfer size or digest');
      if (store.get(key)) {
        await stream.cancel();
        return false;
      }
      function commit(bytes: Uint8Array | null, remote?: { blobId: string; sha256: string; size: number }) {
        if (store.get(key)) throw new DestinationTaken({ target: key });
        if (store.get(durableObjectPath.dirname(key))?.kind !== 'directory') throw new Error('Missing transfer parent');
        writeFileEntry(storage, key, 'file', bytes, remote);
        sql.exec('UPDATE po_fs_entries SET transfer_op_id=? WHERE path=?', op.opId, key);
      }
      try {
        if (blobs && needsSpill(size, 0)) {
          await blobs.publish({ stream, size, sha256, opId: op.opId }, ({ blobId }) =>
            commit(null, { blobId, size, sha256 }),
          );
        } else {
          const bytes = new Uint8Array(size);
          let offset = 0;
          await stream.pipeTo(
            new WritableStream<Uint8Array>({
              write(chunk) {
                bytes.set(chunk, offset);
                offset += chunk.length;
              },
            }),
          );
          if (offset !== size || (await digest(bytes)) !== sha256) throw new Error('DO transfer integrity failure');
          if (
            blobs &&
            needsSpill(
              size,
              Number(sql.exec('SELECT inline_bytes_total FROM po_fs_meta WHERE id=1').toArray()[0].inline_bytes_total),
            )
          ) {
            await blobs.publish({ stream: new Response(bytes).body!, size, sha256, opId: op.opId }, ({ blobId }) =>
              commit(null, { blobId, size, sha256 }),
            );
          } else storage.transactionSync(() => commit(bytes));
        }
        return true;
      } catch (error) {
        if (error instanceof DestinationTaken) return false;
        throw error;
      }
    },
    async probe(op) {
      check(op.dstKey, op.dstAuthority);
      const [row] = sql.exec('SELECT transfer_op_id FROM po_fs_entries WHERE path=?', op.dstKey).toArray();
      return !row
        ? null
        : typeof row.transfer_op_id === 'string'
          ? { customMetadata: { opId: row.transfer_op_id } }
          : {};
    },
    async deletePinned(op) {
      source(op);
      sql.exec("DELETE FROM po_fs_entries WHERE path=? AND kind='file' AND file_rev=?", op.srcKey, op.srcMutationGen);
      if (blobs && sql.exec('SELECT 1 FROM po_fs_blob_releases LIMIT 1').toArray().length)
        await blobs.access.schedule();
    },
  };
}
