import { createHash } from 'virtual:po-worker-crypto';

import { R2PutConflict } from '../dataTypes/spaceUploadErrors';
import { defaultEdgeLogger } from './edgeLogger';
import type { R2Mutations } from './r2FileStore';
import { r2StreamMetadata } from './r2Keys';
import { firstVisible, putStream } from './spaceUpload';
import type { TransferEndpoint } from './transferAdapter';
import type { TransferOp } from './transferOps';

// Historical v1 objects predate mutation metadata. Their R2 version, unlike an ETag, is never reused.
function generation(object: R2Object) {
  return object.customMetadata?.mutationGen ?? (object.key.startsWith('v2/') ? undefined : object.version);
}

function matches(object: R2Object, op: TransferOp) {
  return (
    object.version === op.srcVersion &&
    generation(object) === op.srcMutationGen &&
    object.etag === op.srcEtag &&
    object.size === op.srcSize
  );
}

export function r2Transfer(
  bucket: R2Bucket,
  prefix: string,
  key: (target: string) => string,
  mutate: <T>(run: () => Promise<T>) => Promise<T>,
  writerFenced: boolean,
  mutations?: R2Mutations,
): TransferEndpoint {
  const authority = 'r2:' + prefix;
  function source(op: TransferOp) {
    if (
      op.srcAuthority !== authority ||
      op.srcStoreKind !== 'r2' ||
      !op.srcVersion?.trim() ||
      !op.srcEtag?.trim() ||
      typeof op.srcMutationGen !== 'string' ||
      !op.srcMutationGen.trim()
    )
      throw new Error('Invalid R2 transfer pin');
    return key(op.srcKey);
  }
  function destination(op: TransferOp) {
    if (op.dstAuthority !== authority) throw new Error('Wrong R2 destination authority');
    return key(op.dstKey);
  }
  function requireWriter() {
    // R2 has no conditional delete. A local queue cannot fence writes from another DO.
    if (!writerFenced) throw new Error('R2 transfer requires exclusive writer authority');
  }
  return {
    authority,
    async pin(target) {
      const name = key(target);
      const object = (await mutations?.hidden(name)) ? null : await bucket.head(name);
      if (!object) {
        if (await firstVisible(bucket, name + '/', mutations)) throw new Error('Cannot transfer an R2 directory');
        return null;
      }
      requireWriter();
      const srcMutationGen = generation(object);
      if (!object.version?.trim() || !object.etag?.trim() || !srcMutationGen?.trim())
        throw new Error('Missing R2 transfer pin');
      let srcSha256 = object.customMetadata?.sha256;
      if (!name.startsWith('v2/')) {
        const snapshot = await bucket.get(name);
        if (!snapshot || snapshot.version !== object.version) {
          await snapshot?.body.cancel();
          throw new Error('R2 transfer source changed');
        }
        const hash = createHash('sha256');
        await snapshot.body.pipeTo(
          new WritableStream({
            write(chunk) {
              hash.update(chunk);
            },
          }),
        );
        srcSha256 = hash.digest('hex');
      }
      if (!srcSha256 || !/^[a-f0-9]{64}$/.test(srcSha256)) throw new Error('Missing R2 transfer digest');
      return {
        srcStoreKind: 'r2',
        srcMutationGen,
        srcVersion: object.version,
        srcEtag: object.etag,
        srcSize: object.size,
        srcSha256,
      };
    },
    async openPinned(op) {
      requireWriter();
      const name = source(op);
      const object = (await mutations?.hidden(name)) ? null : await bucket.get(name);
      if (!object || !matches(object, op)) {
        await object?.body.cancel();
        throw new Error('R2 transfer source changed');
      }
      return object.body;
    },
    publishExclusive(op, stream) {
      return mutate(async () => {
        try {
          const name = destination(op);
          const sha256 = op.srcSha256;
          if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Missing R2 transfer digest');
          if (await firstVisible(bucket, name + '/', mutations)) return false;
          const metadata = r2StreamMetadata(name, sha256) ?? { sha256, mutationGen: crypto.randomUUID() };
          await putStream(
            bucket,
            name,
            op.srcSize,
            stream,
            {
              onlyIf: { etagDoesNotMatch: '*' },
              customMetadata: { ...metadata, opId: op.opId },
              sha256,
            },
            undefined,
            mutations,
          );
          return true;
        } catch (error) {
          if (error instanceof R2PutConflict) return false;
          throw error;
        } finally {
          if (!stream.locked)
            await stream.cancel().catch(() => defaultEdgeLogger.warn('R2 transfer cancellation failed.'));
        }
      });
    },
    async probe(op) {
      const name = destination(op);
      return (await mutations?.hidden(name)) ? null : bucket.head(name);
    },
    deletePinned(op) {
      return mutate(async () => {
        const name = source(op);
        const object = (await mutations?.hidden(name)) ? null : await bucket.head(name);
        if (!object || !matches(object, op)) return;
        requireWriter();
        // A version names immutable metadata (including mutationGen). The authority rechecks
        // that exact version under its key lock, closing the gap after our generation check.
        if (mutations) await mutations.delete(name, object.version);
        else await bucket.delete([name]);
      });
    },
  };
}
