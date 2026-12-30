import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { migratePostgresSessionSchema, POSTGRES_SESSIONS_SCHEMA } from '@agimon-ai/po-persist';
import { expect, it } from 'vitest';

it('upgrades PostgreSQL v1 sessions in place and isolates collaboration data by session', async () => {
  const db = await openPgliteConnection({ schema: POSTGRES_SESSIONS_SCHEMA });
  try {
    // Retain the production v1 schema and its real checksum, without copying its DDL into the fixture.
    await migratePostgresSessionSchema(db);
    await db.exec(`DROP TABLE prompt_op_receipts;
      DROP TABLE people_journal, human_attachments, human_attachment_staging, assistant_participation, access_epochs;
      DELETE FROM durable_schema_log WHERE version IN (2, 3);
      UPDATE durable_schema SET version = 1;
      INSERT INTO sessions VALUES ('a', 2, 1, 1, 1), ('b', 2, 1, 1, 1);
      INSERT INTO entries VALUES ('a', 1, 1, NULL, 1, '{}')`);
    await expect(migratePostgresSessionSchema(db, { readOnly: true })).rejects.toThrow('read-only');
    await migratePostgresSessionSchema(db);
    expect(await db.all('SELECT version FROM durable_schema_log ORDER BY version')).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
    ]);
    expect(await db.all('SELECT record FROM entries')).toEqual([{ record: '{}' }]);
    for (const id of ['a', 'b']) {
      await db.run("INSERT INTO people_journal VALUES (?, 'event', 1, 'actor', 'private', 1, '{}')", id);
      await db.run("INSERT INTO human_attachments VALUES (?, 'file', 'event', 'actor', 'key', '{}')", id);
      await db.run("INSERT INTO human_attachment_staging VALUES (?, 'stage', 'actor', 'key', 123, '{}')", id);
      await db.run("INSERT INTO assistant_participation VALUES (?, 'pending-off', 2, '{}')", id);
      await db.run("INSERT INTO access_epochs VALUES (?, 'actor', 3)", id);
    }
    await migratePostgresSessionSchema(db);
    await expect(db.run("UPDATE assistant_participation SET state = 'unknown'")).rejects.toThrow();
    await expect(db.run('UPDATE access_epochs SET access_epoch = -1')).rejects.toThrow();
    await db.run("DELETE FROM sessions WHERE session_id = 'a'");
    expect(
      await db.all(`SELECT session_id FROM people_journal UNION ALL SELECT session_id FROM human_attachments
      UNION ALL SELECT session_id FROM human_attachment_staging UNION ALL SELECT session_id FROM assistant_participation
      UNION ALL SELECT session_id FROM access_epochs`),
    ).toEqual(Array(5).fill({ session_id: 'b' }));
  } finally {
    await db.close();
  }
}, 30000);
