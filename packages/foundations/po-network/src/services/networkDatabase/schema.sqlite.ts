import type { PoChildReportOutcome } from '@agimon-ai/po-core/hubChannel';
import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import type { PoSessionDeliveryMode, PoSessionDeliveryInboxState, PoSessionOutboxEntry } from '@agimon-ai/po-session';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

const seed = (prefix: string) => [
  `INSERT INTO ${prefix}_chart (chart_id,revision) VALUES (1,0)`,
  `INSERT INTO ${prefix}_replay_meta (id,total) VALUES (1,NULL)`,
];

export const schema = defineSqliteModel(
  ({ table, index, uniqueIndex, constraintName }) => {
    const outbox = table(
      'outbox',
      {
        entry_seq: lite.integer().primaryKey(),
        session_key: lite.text().notNull(),
        delivery_id: lite.text().notNull(),
        recipient_key: lite.text().notNull(),
        kind: lite.text().notNull(),
        prompt: lite.text().notNull(),
        delivery_mode: lite.text().$type<PoSessionDeliveryMode>().notNull(),
        metadata_json: lite.text().notNull(),
        state: lite.text().$type<'queued' | 'acknowledged' | 'revoked'>().notNull(),
        recipient_state: lite.text().$type<PoSessionDeliveryInboxState>(),
        held_at_admission: lite.text().$type<NonNullable<PoSessionOutboxEntry['heldAtAdmission']>>(),
        created_at: lite.integer().notNull(),
        acknowledged_at: lite.integer(),
      },
      (t) => [
        uniqueIndex('outbox_delivery').on(t.session_key, t.delivery_id),
        index('outbox_kind_created').on(t.session_key, t.kind, sql`created_at DESC`, sql`delivery_id DESC`),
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
        entry_seq: lite.integer().primaryKey(),
        session_key: lite.text().notNull(),
        delivery_id: lite.text().notNull(),
        sender_key: lite.text().notNull(),
        recipient_key: lite.text().notNull(),
        kind: lite.text().notNull(),
        prompt: lite.text().notNull(),
        delivery_mode: lite.text().$type<PoSessionDeliveryMode>().notNull(),
        metadata_json: lite.text().notNull(),
        state: lite.text().$type<PoSessionDeliveryInboxState>().notNull(),
        held_at_admission: lite.text().$type<NonNullable<PoSessionOutboxEntry['heldAtAdmission']>>(),
        created_at: lite.integer().notNull(),
        updated_at: lite.integer().notNull(),
        consumed_at: lite.integer(),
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
        entry_seq: lite.integer().primaryKey(),
        report_key: lite.text().notNull(),
        child_session_id: lite.text(),
        episode: lite.integer(),
        parent_session_id: lite.text().notNull(),
        workspace_id: lite.text().notNull(),
        state: lite.text().$type<'open' | 'reported' | 'delivered' | 'unavailable'>().notNull(),
        steers: lite.integer().notNull().default(0),
        outcome: lite.text().$type<PoChildReportOutcome>(),
        text: lite.text(),
        summary: lite.text(),
        context_json: lite.text(),
        revived_parent: lite.integer().notNull().default(0),
        admit_failures: lite.integer().notNull().default(0),
        delivery_id: lite.text(),
        host_key: lite.text(),
        host_payload: lite.text(),
        reported_at: lite.integer(),
        updated_at: lite.integer().notNull(),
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
      group_id: lite.text().primaryKey(),
      owner_authority: lite.text().notNull(),
      revision: lite.integer().notNull(),
    });
    const enrollments = table(
      'enrollments',
      {
        group_id: lite
          .text()
          .notNull()
          .references(() => groups.group_id, { onDelete: 'cascade' }),
        member_reference: lite.text().notNull(),
      },
      (t) => [lite.primaryKey({ name: constraintName('enrollments_pk'), columns: [t.group_id, t.member_reference] })],
    );
    const adoptions = table('adoptions', {
      source: lite.text().primaryKey(),
    });
    const positions = table(
      'positions',
      {
        position_id: lite.text().primaryKey(),
        title: lite.text().notNull(),
        responsibility: lite.text(),
        workspace_id: lite.text().notNull(),
        role: lite.text().$type<'lead' | 'member'>().notNull(),
        reports_to: lite.text().references((): lite.AnySQLiteColumn => positions.position_id),
        line_suspended: lite.integer().notNull().default(0),
        holder_session_id: lite.text(),
        tenure: lite.integer().notNull().default(0),
        tenure_open: lite.integer().notNull().default(0),
        revision: lite.integer().notNull().default(1),
        created_at: lite.integer().notNull(),
        updated_at: lite.integer().notNull(),
        retired_at: lite.integer(),
      },
      (t) => [
        lite.check(constraintName('positions_role'), sql`role IN ('lead', 'member')`),
        lite.check(constraintName('positions_line_suspended'), sql`line_suspended IN (0, 1)`),
        lite.check(constraintName('positions_tenure_open'), sql`tenure_open IN (0, 1)`),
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
        position_id: lite
          .text()
          .notNull()
          .references(() => positions.position_id),
        tenure: lite.integer().notNull(),
        session_id: lite.text().notNull(),
        started_at: lite.integer().notNull(),
        ended_at: lite.integer(),
        end_reason: lite.text(),
      },
      (t) => [
        lite.check(
          constraintName('tenures_end_reason'),
          sql`end_reason IN ('replaced', 'untrusted', 'removed', 'retired')`,
        ),
        lite.primaryKey({ name: constraintName('tenures_pk'), columns: [t.position_id, t.tenure] }),
      ],
    );
    const chart = table(
      'chart',
      {
        chart_id: lite.integer().primaryKey(),
        revision: lite.integer().notNull(),
      },
      () => [lite.check(constraintName('chart_chart_id'), sql`chart_id = 1`)],
    );
    const intents = table(
      'intents',
      {
        scope: lite.text().notNull(),
        attempt_id: lite.text().notNull(),
        digest: lite.text().notNull(),
        network_id: lite.text().notNull(),
        host_id: lite.text().notNull(),
        workspace_id: lite.text().notNull(),
        kind: lite.text().notNull(),
        status: lite.text().notNull(),
        receipt: lite.text().notNull(),
        generation: lite.integer(),
        delegation_id: lite.text(),
        parent_generation: lite.integer(),
        cancelled: lite.integer().notNull().default(0),
        cursor: lite.text(),
        created_at: lite.integer().notNull(),
        updated_at: lite.integer().notNull(),
      },
      (t) => [
        lite.primaryKey({ name: constraintName('intents_pk'), columns: [t.scope, t.attempt_id] }),
        index('placement_quota').on(t.scope, t.kind, t.created_at),
      ],
    );
    const controls = table(
      'controls',
      {
        scope: lite.text().notNull(),
        control_id: lite.text().notNull(),
        digest: lite.text().notNull(),
        applied: lite.integer().notNull().default(0),
        created_at: lite.integer().notNull(),
      },
      (t) => [lite.primaryKey({ name: constraintName('controls_pk'), columns: [t.scope, t.control_id] })],
    );
    const replays = table(
      'replays',
      { signature: lite.text().primaryKey(), expires_at: lite.integer().notNull(), host_id: lite.text() },
      (t) => [
        index('replay_expiry').on(t.expires_at, t.signature),
        index('replay_host_expiry').on(t.host_id, t.expires_at),
      ],
    );
    const replayMeta = table('replay_meta', { id: lite.integer().primaryKey(), total: lite.integer() });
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
  { explicitOnInsert: ['chart.chart_id', 'replayMeta.id'], extensions: seed },
);
