import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(
  ({ table, index, constraintName }) => {
    const replay = table(
      'replay',
      { scope: lite.text().notNull(), nonce: lite.text().notNull(), expires_at: lite.integer().notNull() },
      (t) => [
        lite.primaryKey({ name: constraintName('replay_pk'), columns: [t.scope, t.nonce] }),
        index('replay_expiry').on(t.expires_at),
      ],
    );
    const shares = table(
      'shares',
      {
        workspace: lite.text().notNull(),
        issuer: lite.text().notNull(),
        subject: lite.text().notNull(),
        permissions: lite.text().notNull(),
      },
      (t) => [lite.primaryKey({ name: constraintName('shares_pk'), columns: [t.workspace, t.issuer, t.subject] })],
    );
    const consent = table(
      'consent',
      {
        workspace: lite.text().notNull(),
        issuer: lite.text().notNull(),
        subject: lite.text().notNull(),
        calling_host: lite.text().notNull(),
        operations: lite.text().notNull(),
      },
      (t) => [
        lite.primaryKey({
          name: constraintName('consent_pk'),
          columns: [t.workspace, t.issuer, t.subject, t.calling_host],
        }),
      ],
    );
    const feed = table('feed', { issuer: lite.text().primaryKey(), state_json: lite.text().notNull() });
    const work = table('work', {
      work_id: lite.text().primaryKey(),
      grant_json: lite.text().notNull(),
      paused: lite.integer().notNull().default(0),
      delegated_token: lite.text(),
      token_expires_at: lite.integer(),
    });
    const admissions = table(
      'admissions',
      {
        occurrence_id: lite.text().notNull(),
        destination: lite.text().notNull(),
        action_digest: lite.text().notNull(),
        receipt_json: lite.text().notNull(),
      },
      (t) => [
        lite.primaryKey({
          name: constraintName('admissions_pk'),
          columns: [t.occurrence_id, t.destination, t.action_digest],
        }),
      ],
    );
    const provider_consents = table(
      'provider_consents',
      {
        workspace: lite.text().notNull(),
        host: lite.text().notNull(),
        package: lite.text().notNull(),
        record_json: lite.text().notNull(),
      },
      (t) => [
        lite.primaryKey({ name: constraintName('provider_consents_pk'), columns: [t.workspace, t.host, t.package] }),
      ],
    );
    const host_pair_grants = table(
      'host_pair_grants',
      { calling: lite.text().notNull(), target: lite.text().notNull(), grant_json: lite.text().notNull() },
      (t) => [lite.primaryKey({ name: constraintName('host_pair_grants_pk'), columns: [t.calling, t.target] })],
    );
    const authority = table(
      'authority',
      { singleton: lite.integer().primaryKey(), generation: lite.text().notNull() },
      () => [lite.check(constraintName('authority_check_0'), sql`singleton=1`)],
    );
    return { replay, shares, consent, feed, work, admissions, provider_consents, host_pair_grants, authority };
  },
  { explicitOnInsert: ['authority.singleton'] },
);
