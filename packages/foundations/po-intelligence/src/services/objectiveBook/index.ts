import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { ObjectiveBookError, ObjectiveRevisionError, TrialEnd } from '../../dataTypes/objectiveBookErrors';
import { objectivePeriod } from '../objectivePeriod';
import type { ProfileObjective } from '../objectives/type';
import { store, matches } from '../storage';
import { type ClaimFacts, createCheckedClaim } from './checkedClaim';
import { createConfirmation } from './confirmation';
import { createCorrections } from './corrections';
import { createDecisions } from './decisions';
import { createMeasurements, sharedMetric } from './measurements';
import { bookStatus } from './numbers';
import { ORGANIZATION_ID, PROFILE_APPROVAL } from './reference';
import { createReports } from './reports';
import { createReviews, ownsObjective } from './reviews';
import { keyText, keyValues, listObjectives, readObjective, rootOf, toReading } from './rows';
import { effectiveRules, readRules, writeRules } from './rules';
import type {
  BookCaller,
  BookObjective,
  BookSetup,
  ObjectiveApproval,
  ObjectiveBook,
  ObjectiveBookOptions,
  ObjectiveChange,
  ObjectiveDraft,
  ObjectiveKey,
  ObjectiveReading,
  ObjectiveReadingInput,
} from './type';
import { createViews } from './views';

export type * from './type';

const TABLES = [
  'objectives',
  'revisions',
  'readings',
  'decisions',
  'rules',
  'reports',
  'lessons',
  'daily_reviews',
  'views',
  'corrections',
] as const;
const MAX_ID = 200;
const MAX_TEXT = 2_048;

const invalid = (detail: string): never => {
  throw new ObjectiveBookError({ fault: 'invalid', detail });
};

function checkKey(key: ObjectiveKey): void {
  for (const id of [key.ownerId, key.objectiveId])
    if (id.trim() !== id || id === '' || id.length > MAX_ID) invalid('It needs an owner and an ID.');
  if (key.ownerType === 'organization' && key.ownerId !== ORGANIZATION_ID) invalid('This organization does not exist.');
}

function checkDraft(draft: ObjectiveDraft): void {
  for (const text of [draft.measure, draft.unit, draft.doneCondition, draft.requiredEvidence])
    if (text.trim() === '' || text.length > MAX_TEXT) invalid('It needs a measure, unit, done condition and evidence.');
  if (!Number.isFinite(draft.startValue) || !Number.isFinite(draft.target)) invalid('Its numbers must be finite.');
  if (draft.target <= draft.startValue)
    invalid(
      'Its target must be above its starting value. Restate something you want to reduce, such as "customers kept".',
    );
  if (draft.kind === 'level' && draft.numberSource === 'children')
    invalid('Levels never add up, so it needs its own number.');
  if (draft.window === undefined && !Number.isFinite(Date.parse(draft.deadline)))
    invalid('Its deadline is not a date.');
  try {
    objectivePeriod(draft, 0);
  } catch {
    invalid('Its time zone is not known.');
  }
}

/** What a profile objective means in the book. A profile has no starting value, so it starts at zero. */
function profileDraft(objective: ProfileObjective): ObjectiveDraft {
  const { measure, unit, target, doneCondition, requiredEvidence } = objective;
  const timing = objective.window === undefined ? { deadline: objective.deadline } : { window: objective.window };
  return {
    ...timing,
    measure,
    unit,
    target,
    doneCondition,
    requiredEvidence,
    kind: 'count',
    startValue: 0,
    numberSource: 'own',
  };
}

const sameDraft = (a: ObjectiveDraft, b: ObjectiveDraft): boolean =>
  JSON.stringify(draftValues(a)) === JSON.stringify(draftValues(b));

const draftValues = (draft: ObjectiveDraft) => [
  draft.measure,
  draft.unit,
  draft.kind,
  draft.startValue,
  draft.target,
  draft.doneCondition,
  draft.requiredEvidence,
  draft.window?.period ?? null,
  draft.window?.timeZone ?? null,
  draft.deadline ?? null,
  draft.numberSource,
  ...(draft.parent === undefined ? [null, null, null] : keyValues(draft.parent)),
];

export function createObjectiveBook(options: ObjectiveBookOptions): ObjectiveBook {
  const { connection } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  const positions = () => {
    const service = options.positions();
    if (!service) throw new ObjectiveBookError({ fault: 'positions-unavailable' });
    return service;
  };

  const insertRevision = async (
    tx: ScopedPoDbTransaction,
    key: ObjectiveKey,
    revision: number,
    draft: ObjectiveDraft,
    approval: ObjectiveApproval,
    at: number,
  ) => {
    if (draft.parent !== undefined && !(await readObjective(tx, draft.parent)))
      throw new ObjectiveBookError({ fault: 'parent-missing' });
    await store(tx).insert('revisions', {
      owner_type: key.ownerType,
      owner_id: key.ownerId,
      objective_id: key.objectiveId,
      revision: revision,
      measure: draft.measure,
      unit: draft.unit,
      kind: draft.kind,
      start_value: draft.startValue,
      target: draft.target,
      done_condition: draft.doneCondition,
      required_evidence: draft.requiredEvidence,
      period: draft.window?.period ?? null,
      time_zone: draft.window?.timeZone ?? null,
      deadline: draft.deadline ?? null,
      number_source: draft.numberSource,
      parent_owner_type: draft.parent?.ownerType ?? null,
      parent_owner_id: draft.parent?.ownerId ?? null,
      parent_objective_id: draft.parent?.objectiveId ?? null,
      reason: approval.reason,
      approved_by: approval.approvedBy,
      decision_id: approval.decisionId ?? null,
      created_at: at,
    });
  };

  const applyChange = async (tx: ScopedPoDbTransaction, change: ObjectiveChange, approval: ObjectiveApproval) => {
    checkKey(change.key);
    const known = await readObjective(tx, change.key);
    const at = now();
    if (change.kind === 'create') {
      // A retired ID keeps its history, so a new objective never inherits it.
      if (known) throw new ObjectiveBookError({ fault: 'exists' });
      checkDraft(change.draft);
      await store(tx).insert('objectives', {
        owner_type: change.key.ownerType,
        owner_id: change.key.ownerId,
        objective_id: change.key.objectiveId,
        revision: 1,
        created_at: at,
        updated_at: at,
      });
      await insertRevision(tx, change.key, 1, change.draft, approval, at);
      return;
    }
    if (!known) throw new ObjectiveBookError({ fault: 'missing' });
    if (known.revision !== change.expectedRevision) throw new ObjectiveRevisionError({ current: known.revision });
    if (known.retired) throw new ObjectiveBookError({ fault: 'retired' });
    if (change.kind === 'retire') {
      await store(tx).update('objectives', { retired_at: at, updated_at: at }, (t) => matches(t, change.key));
      return;
    }
    checkDraft(change.draft);
    await insertRevision(tx, change.key, known.revision + 1, change.draft, approval, at);
    await store(tx).update('objectives', { revision: sql`revision + 1`, updated_at: at }, (t) =>
      matches(t, change.key),
    );
  };

  /** Runs after every change in the batch, so a parent and child can be created together. */
  const checkLinks = async (tx: ScopedPoDbTransaction, changes: readonly ObjectiveChange[]) => {
    for (const change of changes) {
      if (change.kind === 'retire' || change.draft.parent === undefined) continue;
      const parent = await readObjective(tx, change.draft.parent);
      if (!parent || parent.retired) throw new ObjectiveBookError({ fault: 'parent-missing' });
      await rootOf(tx, change.draft.parent, change.key);
    }
  };

  /** Parents before children: a link may point at an objective created in the same batch. */
  const ordered = (changes: readonly ObjectiveChange[]): readonly ObjectiveChange[] => {
    const waiting = new Map(changes.map((change) => [keyText(change.key), change]));
    if (waiting.size !== changes.length)
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'Change each objective once at a time.' });
    const result: ObjectiveChange[] = [];
    const place = (change: ObjectiveChange) => {
      if (!waiting.delete(keyText(change.key))) return;
      const parent = change.kind === 'retire' ? undefined : change.draft.parent;
      const first = parent && waiting.get(keyText(parent));
      if (first) place(first);
      result.push(change);
    };
    for (const change of changes) place(change);
    return result;
  };

  /** Checked inside the transaction that acts on it. Trust and tenure may end at any moment. */
  const holder = (caller: BookCaller): PoPosition => {
    const check = positions().verifyCaller(caller);
    if (!check.ok) throw new ObjectiveBookError({ fault: 'not-allowed' });
    return check.position;
  };
  const mayReport = (position: PoPosition, key: ObjectiveKey): boolean => ownsObjective(positions(), position, key);

  /** A replaced reading stays on record and can no longer be corrected or confirmed. */
  const readCurrent = async (tx: ScopedPoDbTransaction, readingId: string) => {
    const row = await store(tx).first('readings', (t) => ({
      where: and(eq(t.reading_id, readingId), isNull(t.replaced_by)),
    }));
    return row && toReading(row);
  };
  const readReading = async (tx: ScopedPoDbTransaction, readingId: string) => {
    const row = await store(tx).first('readings', (t) => ({ where: eq(t.reading_id, readingId) }));
    return row && toReading(row);
  };

  /** One piece of evidence counts once in a whole tree, whoever submits it and at whatever level. */
  const checkEvidence = async (tx: ScopedPoDbTransaction, input: ObjectiveReadingInput) => {
    const uses = await store(tx).list('readings', (t) => ({
      where: and(eq(t.evidence_key, input.evidenceKey), isNull(t.replaced_by)),
    }));
    const root = keyText(await rootOf(tx, input.key));
    for (const row of uses) {
      const use = toReading(row);
      if (use.readingId !== input.corrects && keyText(await rootOf(tx, use.key)) === root)
        throw new ObjectiveBookError({ fault: 'evidence-used' });
    }
  };

  const insertReading = async (
    tx: ScopedPoDbTransaction,
    input: ObjectiveReadingInput,
    facts: ClaimFacts & { position?: PoPosition; sessionId?: string },
  ): Promise<ObjectiveReading> => {
    if (!Number.isFinite(input.amount) || input.evidenceKey.trim() === '' || input.readingId.trim() === '')
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'A result needs an ID, a number and evidence.' });
    const objective = await readObjective(tx, input.key);
    if (!objective) throw new ObjectiveBookError({ fault: 'missing' });
    const repeated = await readReading(tx, input.readingId);
    if (repeated) {
      const same =
        keyText(repeated.key) === keyText(input.key) &&
        repeated.amount === input.amount &&
        repeated.evidenceKey === input.evidenceKey &&
        repeated.sourceId === facts.sourceId;
      if (!same) throw new ObjectiveBookError({ fault: 'reading-conflict' });
      return repeated;
    }
    if (objective.retired) throw new ObjectiveBookError({ fault: 'retired' });
    if (objective.revision !== input.expectedRevision)
      throw new ObjectiveRevisionError({ current: objective.revision });
    if (objective.numberSource === 'children')
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'Its number comes from its children.' });
    if (objective.kind === 'count' && input.amount < 0 && facts.period === undefined)
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'A count cannot be negative.' });
    const at = now();
    const period = facts.period ?? objectivePeriod(objective, at);
    if (facts.periodStart !== undefined && facts.periodStart !== period.start)
      throw new ObjectiveBookError({ fault: 'changed' });
    if (input.corrects !== undefined) {
      const old = await readCurrent(tx, input.corrects);
      if (!old || keyText(old.key) !== keyText(input.key) || old.period.start !== period.start)
        throw new ObjectiveBookError({ fault: 'reading-missing' });
    }
    await checkEvidence(tx, input);
    await store(tx).insert('readings', {
      reading_id: input.readingId,
      owner_type: input.key.ownerType,
      owner_id: input.key.ownerId,
      objective_id: input.key.objectiveId,
      revision: objective.revision,
      period_start: period.start,
      period_end: period.end,
      amount: input.amount,
      proof: facts.proof,
      evidence_key: input.evidenceKey,
      source_id: facts.sourceId,
      position_id: facts.position?.id ?? null,
      tenure: facts.position?.tenure ?? null,
      session_id: facts.sessionId ?? null,
      recorded_at: at,
    });
    if (input.corrects !== undefined)
      await store(tx).update('readings', { replaced_by: input.readingId }, (t) => eq(t.reading_id, input.corrects!));
    return (await readReading(tx, input.readingId))!;
  };

  const committed = async <T>(work: (tx: ScopedPoDbTransaction) => Promise<T>): Promise<T> => {
    const result = await connection.transaction(work);
    changed();
    return result;
  };

  const reporter = (caller: BookCaller, key: ObjectiveKey): PoPosition => {
    const position = holder(caller);
    if (!mayReport(position, key)) throw new ObjectiveBookError({ fault: 'not-allowed' });
    return position;
  };
  const claimAs = (caller: BookCaller, input: ObjectiveReadingInput, facts: ClaimFacts) =>
    committed(async (tx) => {
      const position = reporter(caller, input.key);
      if ((await effectiveRules(tx, position)).paused) throw new ObjectiveBookError({ fault: 'paused' });
      if (await sharedMetric(tx, input.key))
        throw new ObjectiveBookError({
          fault: 'invalid',
          detail: 'Its number comes from a source the owner shares, so it takes no claims.',
        });
      return insertReading(tx, input, { ...facts, position, sessionId: caller.sessionId });
    });

  const applyAll = async (
    tx: ScopedPoDbTransaction,
    changes: readonly ObjectiveChange[],
    approval: ObjectiveApproval,
  ) => {
    for (const change of ordered(changes)) await applyChange(tx, change, approval);
    await checkLinks(tx, changes);
  };
  const decisions = createDecisions({
    connection,
    positions,
    now,
    newId,
    holder,
    apply: (tx, change, approval) => applyAll(tx, [change], approval),
    changed,
  });

  const measurements = createMeasurements({
    connection,
    sources: options.sources ?? (() => []),
    newId,
    insert: insertReading,
    changed,
  });

  const confirmation = createConfirmation({ connection, positions: options.positions, now, holder, committed });

  const applySetup = async (tx: ScopedPoDbTransaction, setup: BookSetup, approval: ObjectiveApproval) => {
    for (const { scope, expectedRevision, rules } of setup.rules)
      await writeRules(tx, scope, expectedRevision, rules, now());
    if (setup.objectives.length > 0) await applyAll(tx, setup.objectives, approval);
    await measurements.check(
      tx,
      setup.rules.map(({ scope }) => scope),
    );
  };

  const currentStatus = async (key: ObjectiveKey) => {
    const objective = await readObjective(connection, key);
    if (!objective) throw new ObjectiveBookError({ fault: 'missing' });
    return bookStatus(connection, objective, now(), measurements.isUnreadable);
  };

  return {
    decisions,
    measurements: measurements.service,
    reports: createReports(connection, now),
    reviews: createReviews({ connection, positions, now, newId, holder }),
    corrections: createCorrections({ connection, now, holder }),
    views: createViews({ connection, positions, now, holder, status: currentStatus, changed }),
    setup: (setup, approval) => committed((tx) => applySetup(tx, setup, approval)),
    async checkSetup(setup) {
      const end = new TrialEnd();
      try {
        await connection.transaction(async (tx) => {
          await applySetup(tx, setup, { reason: 'Check only.', approvedBy: 'nobody' });
          throw end;
        });
      } catch (error) {
        if (error !== end) throw error;
      }
    },
    rules: (scope) => readRules(connection, scope),
    rulesFor: (position) => effectiveRules(connection, position),
    setRules: (scope, expectedRevision, rules) =>
      committed(async (tx) => {
        const saved = await writeRules(tx, scope, expectedRevision, rules, now());
        await measurements.check(tx, [scope]);
        return saved;
      }),
    exportAll: () =>
      connection.transaction(async (tx) => {
        const tables: Record<string, readonly object[]> = {};
        for (const name of TABLES) tables[name] = await store(tx).list(name);
        return { version: 1 as const, tables };
      }),
    apply: (changes, approval) =>
      committed(async (tx) => {
        await applyAll(tx, changes, approval);
        const saved: BookObjective[] = [];
        for (const { key } of changes) saved.push((await readObjective(tx, key))!);
        return saved;
      }),
    read: (key) => readObjective(connection, key),
    list: (owner) => listObjectives(connection, owner),
    claim: (caller, input) => claimAs(caller, input, { proof: 'claimed', sourceId: 'assistant' }),
    claimChecked: createCheckedClaim({
      now,
      mayClaim: (caller, key) => void reporter(caller, key),
      readObjective: (key) => readObjective(connection, key),
      readReading: (readingId) => readReading(connection, readingId),
      claim: claimAs,
    }),
    recordFromSource: ({ sourceId, proof, ...input }) =>
      committed((tx) => insertReading(tx, input, { proof, sourceId })),
    confirm: confirmation.confirm,
    unconfirmed: confirmation.unconfirmed,
    async status(key, at) {
      if (at === undefined) return currentStatus(key);
      const objective = await readObjective(connection, key);
      if (!objective) throw new ObjectiveBookError({ fault: 'missing' });
      // A source that cannot be read now says nothing about a period that already closed.
      return bookStatus(connection, objective, at);
    },
    async importReceipts(positionId, sessionId, objectives, receipts) {
      const result = await connection.transaction(async (tx) => {
        const definitions = new Map(objectives.map((objective) => [objective.id, objective]));
        const revisions = new Map<string, number>();
        const unmatched = new Set<string>();
        const revisionFor = async (objectiveId: string): Promise<number | undefined> => {
          const cached = revisions.get(objectiveId);
          if (cached !== undefined) return cached;
          const definition = definitions.get(objectiveId);
          if (!definition || definition.target <= 0) return undefined;
          const key: ObjectiveKey = { ownerType: 'position', ownerId: positionId, objectiveId };
          const draft = profileDraft(definition);
          const known = await readObjective(tx, key);
          // An objective the book already owns under this ID is a different one.
          if (known && (known.approvedBy !== PROFILE_APPROVAL || known.retired)) return undefined;
          const approval = { reason: 'Copied from the profile.', approvedBy: PROFILE_APPROVAL };
          if (!known) await applyChange(tx, { kind: 'create', key, draft }, approval);
          else if (!sameDraft(known, draft))
            await applyChange(tx, { kind: 'change', key, expectedRevision: known.revision, draft }, approval);
          const revision = (await readObjective(tx, key))!.revision;
          revisions.set(objectiveId, revision);
          return revision;
        };
        let imported = 0;
        let alreadyImported = 0;
        for (const receipt of receipts.toSorted((a, b) => a.recordedAt - b.recordedAt)) {
          const readingId = 'receipt:' + receipt.receiptId;
          if (await readReading(tx, readingId)) {
            alreadyImported += 1;
            continue;
          }
          const revision = await revisionFor(receipt.objectiveId);
          const [start, end] = receipt.window.split(':').map(Number);
          if (revision === undefined || !(end! > start!)) {
            unmatched.add(receipt.objectiveId);
            continue;
          }
          await store(tx).insert('readings', {
            reading_id: readingId,
            owner_type: 'position',
            owner_id: positionId,
            objective_id: receipt.objectiveId,
            revision: revision,
            period_start: start!,
            period_end: end!,
            amount: receipt.actual,
            proof: 'claimed',
            evidence_key: receipt.evidenceRef,
            source_id: 'journal',
            session_id: sessionId,
            import_receipt_id: receipt.receiptId,
            recorded_at: receipt.recordedAt,
          });
          if (receipt.corrects !== undefined)
            await store(tx).update('readings', { replaced_by: readingId }, (t) =>
              and(eq(t.reading_id, 'receipt:' + receipt.corrects), isNull(t.replaced_by)),
            );
          imported += 1;
        }
        return { imported, alreadyImported, unmatched: [...unmatched].sort() };
      });
      if (result.imported > 0) changed();
      return result;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
