import type { PoChildReportOutcome } from '@agimon-ai/po-core/hubChannel';
import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import type { PoSessionDeliveryMode, PoSessionDeliveryInboxState, PoSessionOutboxEntry } from '@agimon-ai/po-session';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

const seed = (prefix: string) => [
  `INSERT INTO ${prefix}_chart (chart_id,revision) VALUES (1,0)`,
  `INSERT INTO ${prefix}_replay_meta (id,total) VALUES (1,NULL)`,
];

export const schema = definePostgresModel(
  ({ table, index, uniqueIndex, constraintName }) => {
    const outbox = table(
      'outbox',
      {
        entry_seq: pg
          .bigint({ mode: 'number' })
          .generatedAlwaysAsIdentity({ name: constraintName('outbox_seq') })
          .primaryKey(),
        session_key: pg.text().notNull(),
        delivery_id: pg.text().notNull(),
        recipient_key: pg.text().notNull(),
        kind: pg.text().notNull(),
        prompt: pg.text().notNull(),
        delivery_mode: pg.text().$type<PoSessionDeliveryMode>().notNull(),
        metadata_json: pg.text().notNull(),
        state: pg.text().$type<'queued' | 'acknowledged' | 'revoked'>().notNull(),
        recipient_state: pg.text().$type<PoSessionDeliveryInboxState>(),
        held_at_admission: pg.text().$type<NonNullable<PoSessionOutboxEntry['heldAtAdmission']>>(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        acknowledged_at: pg.bigint({ mode: 'number' }),
      },
      (t) => [
        uniqueIndex('outbox_delivery').on(t.session_key, t.delivery_id),
        index('outbox_kind_created').on(t.session_key, t.kind, t.created_at.desc(), t.delivery_id.desc()),
        index('outbox_sequence').on(t.session_key, t.entry_seq),
        index('outbox_history').on(t.session_key, t.created_at, t.delivery_id),
        index('outbox_unsettled')
          .on(t.session_key, t.entry_seq)
          .where(
            sql`state != 'revoked' AND (recipient_state IS NULL OR recipient_state NOT IN ('admitted','recovery_required','revoked'))`,
          ),
      ],
    );
    const inbox = table(
      'inbox',
      {
        entry_seq: pg
          .bigint({ mode: 'number' })
          .generatedAlwaysAsIdentity({ name: constraintName('inbox_seq') })
          .primaryKey(),
        session_key: pg.text().notNull(),
        delivery_id: pg.text().notNull(),
        sender_key: pg.text().notNull(),
        recipient_key: pg.text().notNull(),
        kind: pg.text().notNull(),
        prompt: pg.text().notNull(),
        delivery_mode: pg.text().$type<PoSessionDeliveryMode>().notNull(),
        metadata_json: pg.text().notNull(),
        state: pg.text().$type<PoSessionDeliveryInboxState>().notNull(),
        held_at_admission: pg.text().$type<NonNullable<PoSessionOutboxEntry['heldAtAdmission']>>(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
        consumed_at: pg.bigint({ mode: 'number' }),
      },
      (t) => [
        uniqueIndex('inbox_delivery').on(t.session_key, t.delivery_id),
        index('inbox_sequence').on(t.session_key, t.entry_seq),
        index('inbox_state').on(t.session_key, t.state, t.entry_seq),
        index('inbox_history').on(t.session_key, t.created_at, t.delivery_id),
      ],
    );
    const reports = table(
      'reports',
      {
        entry_seq: pg
          .bigint({ mode: 'number' })
          .generatedAlwaysAsIdentity({ name: constraintName('reports_seq') })
          .primaryKey(),
        report_key: pg.text().notNull(),
        child_session_id: pg.text(),
        episode: pg.integer(),
        parent_session_id: pg.text().notNull(),
        workspace_id: pg.text().notNull(),
        state: pg.text().$type<'open' | 'reported' | 'delivered' | 'unavailable'>().notNull(),
        steers: pg.integer().notNull().default(0),
        outcome: pg.text().$type<PoChildReportOutcome>(),
        text: pg.text(),
        summary: pg.text(),
        context_json: pg.text(),
        revived_parent: pg.integer().notNull().default(0),
        admit_failures: pg.integer().notNull().default(0),
        delivery_id: pg.text(),
        host_key: pg.text(),
        host_payload: pg.text(),
        reported_at: pg.bigint({ mode: 'number' }),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [
        uniqueIndex('report_key').on(t.report_key),
        index('reports_child').on(t.child_session_id, t.episode),
        index('reports_parent').on(t.parent_session_id, t.state),
        uniqueIndex('reports_host')
          .on(t.host_key)
          .where(sql`host_key IS NOT NULL`),
        index('reports_pending')
          .on(t.parent_session_id, sql`(delivery_id IS NULL)`, t.delivery_id, t.reported_at, t.entry_seq)
          .where(sql`state='reported'`),
        index('reports_revived')
          .on(t.revived_parent, t.parent_session_id)
          .where(sql`state='reported'`),
      ],
    );
    const groups = table('groups', {
      group_id: pg.text().primaryKey(),
      owner_authority: pg.text().notNull(),
      revision: pg.integer().notNull(),
    });
    const enrollments = table(
      'enrollments',
      {
        group_id: pg
          .text()
          .notNull()
          .references(() => groups.group_id, { onDelete: 'cascade' }),
        member_reference: pg.text().notNull(),
      },
      (t) => [pg.primaryKey({ name: constraintName('enrollments_pk'), columns: [t.group_id, t.member_reference] })],
    );
    const adoptions = table('adoptions', {
      source: pg.text().primaryKey(),
    });
    const positions = table(
      'positions',
      {
        position_id: pg.text().primaryKey(),
        title: pg.text().notNull(),
        responsibility: pg.text(),
        workspace_id: pg.text().notNull(),
        role: pg.text().$type<'lead' | 'member'>().notNull(),
        reports_to: pg.text().references((): pg.AnyPgColumn => positions.position_id),
        line_suspended: pg.integer().notNull().default(0),
        holder_session_id: pg.text(),
        tenure: pg.integer().notNull().default(0),
        tenure_open: pg.integer().notNull().default(0),
        revision: pg.integer().notNull().default(1),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
        retired_at: pg.bigint({ mode: 'number' }),
      },
      (t) => [
        pg.check(constraintName('positions_role'), sql`role IN ('lead', 'member')`),
        pg.check(constraintName('positions_line_suspended'), sql`line_suspended IN (0, 1)`),
        pg.check(constraintName('positions_tenure_open'), sql`tenure_open IN (0, 1)`),
        uniqueIndex('one_lead')
          .on(t.workspace_id)
          .where(sql`role='lead' AND retired_at IS NULL`),
        uniqueIndex('one_seat')
          .on(t.holder_session_id)
          .where(sql`holder_session_id IS NOT NULL AND retired_at IS NULL`),
      ],
    );
    const tenures = table(
      'tenures',
      {
        position_id: pg
          .text()
          .notNull()
          .references(() => positions.position_id),
        tenure: pg.integer().notNull(),
        session_id: pg.text().notNull(),
        started_at: pg.bigint({ mode: 'number' }).notNull(),
        ended_at: pg.bigint({ mode: 'number' }),
        end_reason: pg.text(),
      },
      (t) => [
        pg.check(
          constraintName('tenures_end_reason'),
          sql`end_reason IN ('replaced', 'untrusted', 'removed', 'retired')`,
        ),
        pg.primaryKey({ name: constraintName('tenures_pk'), columns: [t.position_id, t.tenure] }),
      ],
    );
    const chart = table(
      'chart',
      {
        chart_id: pg.integer().primaryKey(),
        revision: pg.integer().notNull(),
      },
      () => [pg.check(constraintName('chart_chart_id'), sql`chart_id = 1`)],
    );
    const intents = table(
      'intents',
      {
        scope: pg.text().notNull(),
        attempt_id: pg.text().notNull(),
        digest: pg.text().notNull(),
        network_id: pg.text().notNull(),
        host_id: pg.text().notNull(),
        workspace_id: pg.text().notNull(),
        kind: pg.text().notNull(),
        status: pg.text().notNull(),
        receipt: pg.text().notNull(),
        generation: pg.bigint({ mode: 'number' }),
        delegation_id: pg.text(),
        parent_generation: pg.bigint({ mode: 'number' }),
        cancelled: pg.integer().notNull().default(0),
        cursor: pg.text(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [
        pg.primaryKey({ name: constraintName('intents_pk'), columns: [t.scope, t.attempt_id] }),
        index('placement_quota').on(t.scope, t.kind, t.created_at),
      ],
    );
    const controls = table(
      'controls',
      {
        scope: pg.text().notNull(),
        control_id: pg.text().notNull(),
        digest: pg.text().notNull(),
        applied: pg.integer().notNull().default(0),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [pg.primaryKey({ name: constraintName('controls_pk'), columns: [t.scope, t.control_id] })],
    );
    const replays = table(
      'replays',
      { signature: pg.text().primaryKey(), expires_at: pg.bigint({ mode: 'number' }).notNull(), host_id: pg.text() },
      (t) => [
        index('replay_expiry').on(t.expires_at, t.signature),
        index('replay_host_expiry').on(t.host_id, t.expires_at),
      ],
    );
    const replayMeta = table('replay_meta', { id: pg.integer().primaryKey(), total: pg.integer() });
    return {
      outbox,
      inbox,
      reports,
      groups,
      enrollments,
      adoptions,
      positions,
      tenures,
      chart,
      intents,
      controls,
      replays,
      replayMeta,
    };
  },
  { postgresGeneratedColumns: ['outbox.entry_seq', 'inbox.entry_seq', 'reports.entry_seq'], extensions: seed },
);
