import { expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost.js';
import { cancelQuery, createQueryAbortBuffer, queryAbortCheck } from '../../src/bin/workerHost.js';
import { checkQueryAbort, isFtsStopBound, setFtsBounds } from '../../src/services/queryCancellation.js';

it('checks shared abort flags in SQLite and rolls back and resets between requests', () => {
  const buffer = createQueryAbortBuffer();
  const control: { check(): void; reset?: () => void } = { check: queryAbortCheck(structuredClone(buffer), Infinity) };
  const db = createNodeLogStorageHost(control).openDatabase(':memory:');
  try {
    db.exec('BEGIN');
    setFtsBounds(db, 2, 3);
    for (const id of [1, 4]) {
      let stopped = false;
      try {
        db.prepare('SELECT po_fts_step(?)').get(id);
      } catch (error) {
        stopped = isFtsStopBound(error);
      }
      expect(stopped).toBe(true);
    }
    cancelQuery(buffer);
    expect(() => checkQueryAbort(db)).toThrow('aborted');
    expect(() => db.prepare('SELECT po_check_abort()').get()).toThrow('aborted');
    expect(() =>
      db
        .prepare(
          'WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<128) SELECT sum(po_fts_step(2)) FROM r',
        )
        .get(),
    ).toThrow('aborted');
    control.reset?.();
    control.check = queryAbortCheck(createQueryAbortBuffer(), Infinity);
    db.exec('BEGIN; ROLLBACK');
    expect(db.prepare('SELECT po_fts_step(1) AS ok').get()).toEqual({ ok: 1 });
    control.check = queryAbortCheck(createQueryAbortBuffer(), Date.now());
    expect(() => checkQueryAbort(db)).toThrow('timed out');
  } finally {
    db.close();
  }
});

it('samples FTS and raw rows independently at 64 and 1024 intervals', () => {
  const check = vi.fn();
  const db = createNodeLogStorageHost({ check }).openDatabase(':memory:');
  try {
    db.prepare(
      'WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<1025) SELECT sum(po_fts_step(i)), sum(po_check_abort()) FROM r',
    ).get();
    expect(check).toHaveBeenCalledTimes(17 + 2);
  } finally {
    db.close();
  }
});

it.each(['matched', 'post-filtered'])('stops %s FTS candidate traversal mid-query', (kind) => {
  const buffer = createQueryAbortBuffer();
  const check = queryAbortCheck(structuredClone(buffer), Infinity);
  let samples = 0;
  const control = {
    check() {
      samples++;
      check();
      if (samples === 2) cancelQuery(buffer);
    },
  };
  const db = createNodeLogStorageHost(control).openDatabase(':memory:');
  try {
    db.exec(
      "CREATE VIRTUAL TABLE docs USING fts5(body); WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<4096) INSERT INTO docs SELECT 'needle' FROM r",
    );
    const statement = db.prepare(
      "SELECT count(*) AS n FROM docs WHERE docs MATCH 'needle' AND po_fts_step(rowid)=1 AND body=?",
    );
    expect(() => statement.get(kind === 'matched' ? 'needle' : 'absent')).toThrow('aborted');
    expect(samples).toBe(3);
    control.check = () => {};
    expect(
      db.prepare("SELECT count(*) AS n FROM docs WHERE docs MATCH 'needle' AND po_fts_step(rowid)=1").get(),
    ).toEqual({ n: 4096 });
  } finally {
    db.close();
  }
});
