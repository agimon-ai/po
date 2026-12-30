import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import type { DoFileStorage } from './doFileSystem';
import type { R2Mutations } from './r2FileStore';
import { r2StreamMetadata } from './r2Keys';
import { firstVisible } from './spaceUpload';

interface Item {
  src: string;
  version: string;
  etag: string;
  size: number;
  state: 'pending' | 'publishing' | 'published';
  mutation_gen: string | null;
  dst_version: string | null;
}

/** Retry by the same source/destination pair. No source deletes until the entire tree is published. */
export async function moveR2(
  storage: DoFileStorage,
  bucket: R2Bucket,
  from: string,
  to: string,
  destination: string,
  onlyNew: boolean,
  clearDestination: () => Promise<void>,
  mutations?: R2Mutations,
) {
  const { sql } = storage;
  sql.exec(`CREATE TABLE IF NOT EXISTS r2_moves (
    src TEXT NOT NULL, dst TEXT NOT NULL, op_id TEXT UNIQUE NOT NULL, only_new INTEGER NOT NULL,
    state TEXT NOT NULL, PRIMARY KEY(src,dst)) STRICT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS r2_move_items (
    op_id TEXT NOT NULL, src TEXT NOT NULL, version TEXT NOT NULL, etag TEXT NOT NULL, size INTEGER NOT NULL,
    state TEXT NOT NULL, mutation_gen TEXT, dst_version TEXT, PRIMARY KEY(op_id,src)) STRICT`);
  const [existing] = sql.exec('SELECT op_id,only_new,state FROM r2_moves WHERE src=? AND dst=?', from, to).toArray();
  if (existing && existing.only_new !== Number(onlyNew)) throw new Error('Conflicting R2 move');
  const id = existing ? String(existing.op_id) : crypto.randomUUID();
  const finish = () =>
    storage.transactionSync(() => {
      sql.exec('DELETE FROM r2_move_items WHERE op_id=?', id);
      sql.exec('DELETE FROM r2_moves WHERE op_id=?', id);
    });
  if (!existing || existing.state === 'listing') {
    if (!existing)
      sql.exec(
        "INSERT INTO r2_moves(src,dst,op_id,only_new,state) VALUES(?,?,?,?,'listing')",
        from,
        to,
        id,
        Number(onlyNew),
      );
    sql.exec('DELETE FROM r2_move_items WHERE op_id=?', id);
    function pin(object: R2Object) {
      if (!object.version || !object.etag) throw new Error('Missing R2 source version');
      sql.exec(
        "INSERT INTO r2_move_items(op_id,src,version,etag,size,state) VALUES(?,?,?,?,?,'pending')",
        id,
        object.key,
        object.version,
        object.etag,
        object.size,
      );
    }
    const file = await bucket.head(from);
    if (file && !(await mutations?.hidden(file.key))) pin(file);
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix: from + '/', limit: 128, ...(cursor && { cursor }) });
      const visible: R2Object[] = [];
      for (const obj of page.objects) if (!mutations || !(await mutations.hidden(obj.key))) visible.push(obj);
      storage.transactionSync(() => visible.forEach(pin));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (!sql.exec('SELECT src FROM r2_move_items WHERE op_id=? LIMIT 1', id).toArray().length) return finish();
    sql.exec("UPDATE r2_moves SET state='clearing' WHERE op_id=?", id);
  }
  if (existing?.state !== 'copying') {
    // A directory is taken even if none of its child names collide.
    if (onlyNew) {
      if ((await bucket.head(to)) || (await firstVisible(bucket, to + '/', mutations))) {
        finish();
        throw new DestinationTaken({ target: destination });
      }
    } else await clearDestination();
    sql.exec("UPDATE r2_moves SET state='copying' WHERE op_id=?", id);
  }

  // Ledger reservations are keyed by operation, not by object. Keep IDs bounded and stable on restart.
  const publicationId = (item: Item) => sha256(id + item.src);

  async function copy(item: Item, key: string) {
    function pending() {
      sql.exec("UPDATE r2_move_items SET state='pending' WHERE op_id=? AND src=?", id, item.src);
    }
    if (item.state === 'published') return;
    if (item.state === 'publishing') {
      const probe = (await mutations?.hidden(key)) ? null : await bucket.head(key);
      if (probe?.version && probe.customMetadata?.opId === publicationId(item) && probe.size === item.size) {
        published(probe.version);
        return;
      }
      // Absence alone cannot exclude a delayed PUT. Only an authoritative controller can clear it.
      if (probe || (await mutations?.blocked?.(key)) !== false) throw new Error('Unresolved R2 move publication');
      pending();
    }
    if (await mutations?.hidden(item.src)) throw new Error('R2 move source unavailable');
    const source = await bucket.get(item.src, { onlyIf: { etagMatches: item.etag } });
    if (!source || !('body' in source)) throw new Error('R2 move source unavailable');
    if (source.version !== item.version || source.etag !== item.etag || source.size !== item.size) {
      await source.body.cancel();
      throw new Error('R2 move source changed');
    }
    const sha = source.customMetadata?.sha256;
    const generation = source.customMetadata?.mutationGen ?? null;
    if (key.startsWith('v2/') && (!generation || !sha || !/^[a-f0-9]{64}$/.test(sha))) {
      await source.body.cancel();
      throw new Error('Missing R2 source digest or generation');
    }
    const metadata = r2StreamMetadata(key, sha ?? '');
    sql.exec(
      "UPDATE r2_move_items SET state='publishing',mutation_gen=? WHERE op_id=? AND src=?",
      generation,
      id,
      item.src,
    );
    const options = {
      onlyIf: { etagDoesNotMatch: '*' },
      customMetadata: { ...metadata, opId: publicationId(item) },
    };
    const result = mutations
      ? await mutations.put(key, source.body, item.size, options, item.src, item.version)
      : await bucket.put(key, source.body, options);
    if (!result) {
      pending();
      throw new DestinationTaken({ target: destination });
    }
    if (!result.version) throw new Error('Missing R2 destination version');
    published(result.version);
    function published(version: string) {
      sql.exec(
        "UPDATE r2_move_items SET state='published',dst_version=? WHERE op_id=? AND src=?",
        version,
        id,
        item.src,
      );
    }
  }

  async function remove(item: Item, key: string) {
    const target = (await mutations?.hidden(key)) ? null : await bucket.head(key);
    if (target?.version !== item.dst_version || target?.customMetadata?.opId !== publicationId(item))
      throw new Error('R2 move destination changed');
    const source = (await mutations?.hidden(item.src)) ? null : await bucket.head(item.src);
    if (
      source?.version === item.version &&
      source.etag === item.etag &&
      (source.customMetadata?.mutationGen ?? null) === item.mutation_gen
    ) {
      if (mutations) await mutations.delete(item.src, item.version, key);
      else await bucket.delete([item.src]);
    }
    sql.exec('DELETE FROM r2_move_items WHERE op_id=? AND src=?', id, item.src);
  }

  for (const step of [copy, remove]) {
    let after = '';
    for (;;) {
      const items = sql
        .exec(
          'SELECT src,version,etag,size,state,mutation_gen,dst_version FROM r2_move_items WHERE op_id=? AND src>? ORDER BY src LIMIT 4',
          id,
          after,
        )
        .toArray() as unknown as Item[];
      if (!items.length) break;
      const results = await Promise.allSettled(items.map((item) => step(item, to + item.src.slice(from.length))));
      for (const result of results) {
        if (result.status !== 'rejected') continue;
        // A definitive conflict before any publication must not block a later replacement.
        if (!sql.exec("SELECT src FROM r2_move_items WHERE op_id=? AND state!='pending' LIMIT 1", id).toArray().length)
          finish();
        throw result.reason;
      }
      after = items[items.length - 1]!.src;
    }
  }
  finish();
}
