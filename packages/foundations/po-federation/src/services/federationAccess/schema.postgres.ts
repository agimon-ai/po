import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, index, constraintName }) => {
  const replay = table(
    'replay',
    { scope: pg.text().notNull(), nonce: pg.text().notNull(), expires_at: pg.bigint({ mode: 'number' }).notNull() },
    (t) => [
      pg.primaryKey({ name: constraintName('replay_pk'), columns: [t.scope, t.nonce] }),
      index('replay_expiry').on(t.expires_at),
    ],
  );
  const shares = table(
    'shares',
    {
      workspace: pg.text().notNull(),
      issuer: pg.text().notNull(),
      subject: pg.text().notNull(),
      permissions: pg.text().notNull(),
    },
    (t) => [pg.primaryKey({ name: constraintName('shares_pk'), columns: [t.workspace, t.issuer, t.subject] })],
  );
  const consent = table(
    'consent',
    {
      workspace: pg.text().notNull(),
      issuer: pg.text().notNull(),
      subject: pg.text().notNull(),
      calling_host: pg.text().notNull(),
      operations: pg.text().notNull(),
    },
    (t) => [
      pg.primaryKey({
        name: constraintName('consent_pk'),
        columns: [t.workspace, t.issuer, t.subject, t.calling_host],
      }),
    ],
  );
  const feed = table('feed', { issuer: pg.text().primaryKey(), state_json: pg.text().notNull() });
  const work = table('work', {
    work_id: pg.text().primaryKey(),
    grant_json: pg.text().notNull(),
    paused: pg.integer().notNull().default(0),
    delegated_token: pg.text(),
    token_expires_at: pg.bigint({ mode: 'number' }),
  });
  const admissions = table(
    'admissions',
    {
      occurrence_id: pg.text().notNull(),
      destination: pg.text().notNull(),
      action_digest: pg.text().notNull(),
      receipt_json: pg.text().notNull(),
    },
    (t) => [
      pg.primaryKey({
        name: constraintName('admissions_pk'),
        columns: [t.occurrence_id, t.destination, t.action_digest],
      }),
    ],
  );
  const provider_consents = table(
    'provider_consents',
    {
      workspace: pg.text().notNull(),
      host: pg.text().notNull(),
      package: pg.text().notNull(),
      record_json: pg.text().notNull(),
    },
    (t) => [pg.primaryKey({ name: constraintName('provider_consents_pk'), columns: [t.workspace, t.host, t.package] })],
  );
  const host_pair_grants = table(
    'host_pair_grants',
    { calling: pg.text().notNull(), target: pg.text().notNull(), grant_json: pg.text().notNull() },
    (t) => [pg.primaryKey({ name: constraintName('host_pair_grants_pk'), columns: [t.calling, t.target] })],
  );
  const authority = table(
    'authority',
    { singleton: pg.integer().primaryKey(), generation: pg.text().notNull() },
    () => [pg.check(constraintName('authority_check_0'), sql`singleton=1`)],
  );
  return { replay, shares, consent, feed, work, admissions, provider_consents, host_pair_grants, authority };
});
