import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, isNull, isNotNull } from 'drizzle-orm';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import { sha256 } from '../objectives/receiptIndex';
import { store } from '../storage';
import { readObjective } from './rows';
import { effectiveRules, type EffectiveRules } from './rules';
import type {
  BookCaller,
  BookObjective,
  DecisionEvidence,
  DecisionOutcome,
  ObjectiveApproval,
  ObjectiveChange,
  ObjectiveDecision,
  ObjectiveDecisions,
  ObjectiveKey,
  OwnerReason,
} from './type';

const HOUR = 3_600_000;
const MAX_REASON = 2_000;
const MAX_EVIDENCE = 10;
const MAX_COPY = 4_000;

interface DecisionRow {
  decision_id: string;
  item_revision: number;
  change_json: string;
  basis_json: string;
  digest: string;
  reason: string;
  evidence_json: string;
  author_position_id: string;
  author_tenure: number;
  asked_position_id: string | null;
  asked_tenure: number | null;
  asked_at: number;
  moves_up_at: number | null;
  state: ObjectiveDecision['state'];
  decided_by: string | null;
  outcome_reason: string | null;
  replaced_by: string | null;
}

/** Everything a decision rests on. If any of it differs when the answer arrives, the answer is void. */
interface Basis {
  readonly before?: BookObjective;
  readonly parentRevision?: number;
  readonly route: readonly (readonly [string, number])[];
  readonly rules: EffectiveRules['basis'];
  readonly evidence: readonly (readonly [string, string])[];
  /** Positions that were asked already. An item only ever moves up. */
  readonly passed: readonly string[];
}

/** The reason only explains the item. It stays out of the digest, so it can never void an answer. */
type StoredBasis = Basis & { readonly ownerReason?: OwnerReason };

export interface DecisionsOptions {
  readonly connection: ScopedPoDbNamespace;
  readonly positions: () => PoPositionsService;
  readonly now: () => number;
  readonly newId: () => string;
  readonly holder: (caller: BookCaller) => PoPosition;
  readonly apply: (tx: ScopedPoDbTransaction, change: ObjectiveChange, approval: ObjectiveApproval) => Promise<void>;
  readonly changed: () => void;
}

const toDecision = (row: DecisionRow): ObjectiveDecision => {
  const basis = JSON.parse(row.basis_json) as StoredBasis;
  return {
    decisionId: row.decision_id,
    itemRevision: Number(row.item_revision),
    change: JSON.parse(row.change_json) as ObjectiveChange,
    ...(basis.before === undefined ? {} : { before: basis.before }),
    digest: row.digest,
    reason: row.reason,
    evidence: JSON.parse(row.evidence_json) as DecisionEvidence[],
    author: { positionId: row.author_position_id, tenure: Number(row.author_tenure) },
    ...(row.asked_position_id === null
      ? {}
      : { asked: { positionId: row.asked_position_id, tenure: Number(row.asked_tenure) } }),
    ...(basis.ownerReason === undefined ? {} : { ownerReason: basis.ownerReason }),
    askedAt: Number(row.asked_at),
    ...(row.moves_up_at === null ? {} : { movesUpAt: Number(row.moves_up_at) }),
    state: row.state,
    ...(row.decided_by === null ? {} : { decidedBy: row.decided_by }),
    ...(row.outcome_reason === null ? {} : { outcomeReason: row.outcome_reason }),
    ...(row.replaced_by === null ? {} : { replacedBy: row.replaced_by }),
  };
};

const onlyTargetChanged = (before: BookObjective, change: Extract<ObjectiveChange, { kind: 'change' }>): boolean => {
  const { target: _new, ...draft } = change.draft;
  const same = (name: string, value: unknown) =>
    JSON.stringify((before as unknown as Record<string, unknown>)[name]) === JSON.stringify(value);
  const names = new Set([...Object.keys(draft), 'parent', 'window', 'deadline']);
  return [...names].every((name) => same(name, (draft as Record<string, unknown>)[name]));
};

/** How far a target moves, as a share of the distance from its starting value. */
const movePercent = (before: BookObjective, target: number): number =>
  (Math.abs(target - before.target) / (before.target - before.startValue)) * 100;

/** The nearest position that may move the target furthest, when its limit is all that stopped it. */
function limitReached(
  deciders: readonly { readonly id: string; readonly rules: EffectiveRules }[],
  change: ObjectiveChange,
  before: BookObjective | undefined,
): OwnerReason | undefined {
  if (change.kind !== 'change' || before === undefined || change.draft.target === before.target) return undefined;
  const direction = change.draft.target > before.target ? 'raise' : 'lower';
  const rewritten = !onlyTargetChanged(before, change);
  let found: { positionId: string; allowed: number } | undefined;
  for (const { id, rules } of deciders) {
    const allowed = rules.targetChange?.[direction === 'raise' ? 'raisePercent' : 'lowerPercent'] ?? 0;
    if (allowed > (found?.allowed ?? 0) && !(rewritten && !rules.mayAssign)) found = { positionId: id, allowed };
  }
  return found && { kind: 'limit', direction, ...found, asked: movePercent(before, change.draft.target) };
}

/** Whether this position's rules cover the exact change. A moved target always needs the target rule as well. */
function rulesAllow(rules: EffectiveRules, change: ObjectiveChange, before: BookObjective | undefined): boolean {
  if (change.kind !== 'change' || before === undefined) return rules.mayAssign;
  if (!onlyTargetChanged(before, change) && !rules.mayAssign) return false;
  const move = change.draft.target - before.target;
  if (move === 0) return rules.mayAssign;
  const limit = move > 0 ? rules.targetChange?.raisePercent : rules.targetChange?.lowerPercent;
  if (limit === undefined) return false;
  return movePercent(before, change.draft.target) <= limit;
}

const sameKey = (one: ObjectiveKey, other: ObjectiveKey | undefined): boolean =>
  one.ownerType === other?.ownerType && one.ownerId === other.ownerId && one.objectiveId === other.objectiveId;

const hasWithheld = (evidence: readonly DecisionEvidence[]) => evidence.some(({ withheld }) => withheld !== undefined);

export function createDecisions(options: DecisionsOptions): ObjectiveDecisions {
  const { connection, now, positions } = options;

  const read = async (tx: ScopedPoDbTransaction, decisionId: string) => {
    const row = await store(tx).first('decisions', (t) => ({ where: eq(t.decision_id, decisionId) }));
    return row && { ...toDecision(row), basis: JSON.parse(row.basis_json) as Basis };
  };
  type Stored = NonNullable<Awaited<ReturnType<typeof read>>>;
  /** The basis is the host's own check. Its parts that people need are shown as before, asked and evidence. */
  const view = ({ basis: _basis, ...decision }: Stored): ObjectiveDecision => decision;

  /** The position whose people a key belongs to, or undefined for the whole organization. */
  const ownerPosition = (key: ObjectiveKey): string | undefined =>
    key.ownerType === 'position'
      ? key.ownerId
      : key.ownerType === 'workspace'
        ? positions()
            .list()
            .find((position) => position.workspaceId === key.ownerId && position.role === 'lead')?.id
        : undefined;
  const above = (positionId: string): readonly (readonly [string, number])[] =>
    positions()
      .route(positionId)
      .steps.flatMap((step) =>
        step.positionId === undefined || step.tenure === undefined ? [] : [[step.positionId, step.tenure] as const],
      );

  const seat = (positionId: string): PoPosition | undefined =>
    positions()
      .list()
      .find((position) => position.id === positionId);

  /**
   * Deciding for itself is never allowed, so the affected position must sit below the one that decides
   * and be filled by a different assistant.
   */
  const covers = (by: PoPosition, change: ObjectiveChange, before: BookObjective | undefined): boolean => {
    const decider = by.id;
    const affected = ownerPosition(change.key);
    if (affected === undefined || affected === decider) return false;
    if (seat(affected)?.holderSessionId === by.holderSessionId) return false;
    if (!above(affected).some(([id]) => id === decider)) return false;
    const parent = change.kind === 'retire' ? undefined : change.draft.parent;
    // Only attaching to a parent needs a say over it. A link that stays was decided when it was made.
    if (parent === undefined || sameKey(parent, before?.parent)) return true;
    // A child may support the decider's own objective. Linking it higher is for someone higher.
    const parentOwner = ownerPosition(parent);
    return parentOwner !== undefined && (parentOwner === decider || above(parentOwner).some(([id]) => id === decider));
  };

  const readingState = async (tx: ScopedPoDbTransaction, readingId: string): Promise<string> => {
    const row = await store(tx).first('readings', (t) => ({ where: eq(t.reading_id, readingId) }));
    return row ? JSON.stringify([row.proof, Number(row.amount), row.replaced_by]) : 'missing';
  };

  /** Finds who decides, nearest first, and records what that answer depends on. No allowed position means the owner. */
  const route = async (
    tx: ScopedPoDbTransaction,
    author: PoPosition,
    change: ObjectiveChange,
    evidence: readonly DecisionEvidence[],
    passed: readonly string[],
  ) => {
    const before = await readObjective(tx, change.key);
    const parent = change.kind === 'retire' ? undefined : change.draft.parent;
    const steps = above(author.id);
    const revisions: EffectiveRules['basis'][number][] = [];
    let asked: { position: PoPosition; hours: number } | undefined;
    const deciders: { id: string; rules: EffectiveRules }[] = [];
    if (covers(author, change, before)) deciders.push({ id: author.id, rules: await effectiveRules(tx, author) });
    // Nobody but the owner may decide on evidence they cannot see.
    const visible = !hasWithheld(evidence);
    const last = steps.reduce((found, [id], index) => (passed.includes(id) ? index : found), -1);
    for (const [index, [id, tenure]] of steps.entries()) {
      const position = seat(id);
      if (!position) continue;
      const rules = await effectiveRules(tx, position);
      revisions.push(...rules.basis);
      const free = asked === undefined && index > last && position.tenureOpen && position.tenure === tenure;
      // Asking its own author again, from another seat, would answer nothing.
      const other = position.holderSessionId !== author.holderSessionId;
      if (!free || !other || !covers(position, change, before)) continue;
      deciders.push({ id, rules });
      if (visible && rulesAllow(rules, change, before)) asked = { position, hours: rules.moveUpAfterHours };
    }
    const readings: (readonly [string, string])[] = [];
    for (const { readingId } of evidence)
      if (readingId !== undefined) readings.push([readingId, await readingState(tx, readingId)]);
    const parentRevision = parent && (await readObjective(tx, parent))?.revision;
    const basis: Basis = {
      ...(before === undefined ? {} : { before }),
      ...(parentRevision === undefined ? {} : { parentRevision }),
      route: steps,
      rules: revisions,
      evidence: readings,
      passed,
    };
    const silent = passed.at(-1);
    const ownerReason: OwnerReason = !visible
      ? { kind: 'withheld' }
      : silent !== undefined
        ? { kind: 'unanswered', positionId: silent }
        : change.key.ownerType === 'organization'
          ? { kind: 'organization' }
          : (limitReached(deciders, change, before) ?? { kind: deciders.length === 0 ? 'nobody' : 'rules' });
    return { asked, basis, ownerReason };
  };

  const digestOf = (change: ObjectiveChange, basis: Basis, reason: string, evidence: readonly DecisionEvidence[]) =>
    sha256(JSON.stringify([change, basis, reason, evidence]), 'hex');

  const insert = async (
    tx: ScopedPoDbTransaction,
    author: PoPosition,
    change: ObjectiveChange,
    reason: string,
    evidence: readonly DecisionEvidence[],
    previous?: { readonly decision: Stored; readonly passed: readonly string[] },
    own?: EffectiveRules,
  ): Promise<ObjectiveDecision> => {
    const routed = await route(tx, author, change, evidence, previous?.passed ?? []);
    const asked = own === undefined ? routed.asked : undefined;
    const basis = own === undefined ? routed.basis : { ...routed.basis, rules: [...own.basis, ...routed.basis.rules] };
    const decisionId = options.newId();
    const at = now();
    const { ownerType, ownerId, objectiveId } = change.key;
    await store(tx).insert('decisions', {
      decision_id: decisionId,
      item_revision: (previous?.decision.itemRevision ?? 0) + 1,
      kind: change.kind,
      owner_type: ownerType,
      owner_id: ownerId,
      objective_id: objectiveId,
      change_json: JSON.stringify(change),
      basis_json: JSON.stringify(
        asked === undefined && own === undefined ? { ...basis, ownerReason: routed.ownerReason } : basis,
      ),
      digest: digestOf(change, basis, reason, evidence),
      reason: reason,
      evidence_json: JSON.stringify(evidence),
      author_position_id: author.id,
      author_tenure: author.tenure,
      asked_position_id: asked?.position.id ?? null,
      asked_tenure: asked?.position.tenure ?? null,
      asked_at: at,
      moves_up_at: asked === undefined ? null : at + asked.hours * HOUR,
      state: 'waiting',
      created_at: at,
    });
    return view((await read(tx, decisionId))!);
  };

  const finish = (
    tx: ScopedPoDbTransaction,
    decisionId: string,
    state: 'applied' | 'declined' | 'cancelled',
    by: string,
    reason: string,
    replacedBy?: string,
  ) =>
    store(tx).update(
      'decisions',
      { state: state, decided_by: by, decided_at: now(), outcome_reason: reason, replaced_by: replacedBy ?? null },
      (t) => and(eq(t.decision_id, decisionId), eq(t.state, 'waiting')),
    );

  const seatedAuthor = (decision: ObjectiveDecision): PoPosition | undefined =>
    positions()
      .list()
      .find(
        ({ id, tenure, tenureOpen }) =>
          id === decision.author.positionId && tenure === decision.author.tenure && tenureOpen,
      );

  /** Cancels an item whose basis moved, and asks again when the proposal still makes sense. */
  const replace = async (
    tx: ScopedPoDbTransaction,
    decision: Stored,
    reason: string,
    passed: readonly string[],
  ): Promise<ObjectiveDecision | undefined> => {
    const author = seatedAuthor(decision);
    const current = await readObjective(tx, decision.change.key);
    const obsolete =
      author === undefined ||
      (decision.change.kind === 'create'
        ? current !== undefined
        : current?.revision !== decision.basis.before?.revision);
    const next = obsolete
      ? undefined
      : await insert(tx, author, decision.change, decision.reason, decision.evidence, { decision, passed });
    await finish(tx, decision.decisionId, 'cancelled', 'host', reason, next?.decisionId);
    return next;
  };

  /** Undefined while nothing the decision rests on has changed. */
  const staleness = async (tx: ScopedPoDbTransaction, decision: Stored): Promise<string | undefined> => {
    const author = seatedAuthor(decision);
    if (author === undefined) return 'The assistant that proposed this no longer fills its position.';
    const { asked, basis } = await route(tx, author, decision.change, decision.evidence, decision.basis.passed);
    const same =
      digestOf(decision.change, basis, decision.reason, decision.evidence) === decision.digest &&
      asked?.position.id === decision.asked?.positionId &&
      asked?.position.tenure === decision.asked?.tenure;
    return same ? undefined : 'The objective, chart, rules, trust or evidence changed.';
  };

  const checkText = (reason: string, evidence: readonly DecisionEvidence[]) => {
    if (reason.trim() === '' || reason.length > MAX_REASON)
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'Give a reason.' });
    if (evidence.length > MAX_EVIDENCE || evidence.some(({ copy, withheld }) => (copy ?? withheld).length > MAX_COPY))
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'The evidence is too long to review.' });
  };

  return {
    async propose(caller, change, reason, evidence = []) {
      const result = await connection.transaction(async (tx) => {
        const author = options.holder(caller);
        checkText(reason, evidence);
        const rules = await effectiveRules(tx, author);
        if (rules.paused) throw new ObjectiveBookError({ fault: 'paused' });
        const affected = ownerPosition(change.key);
        const mine =
          affected === author.id || (affected !== undefined && above(affected).some(([id]) => id === author.id));
        const supports = affected === undefined || above(author.id).some(([id]) => id === affected);
        if (!mine && !supports)
          throw new ObjectiveBookError({ fault: 'not-allowed', detail: 'It belongs to another part of the chart.' });
        const before = await readObjective(tx, change.key);
        if (change.kind === 'create' && before) throw new ObjectiveBookError({ fault: 'exists' });
        if (change.kind !== 'create' && before?.revision !== change.expectedRevision)
          throw new ObjectiveBookError({ fault: before ? 'changed' : 'missing' });
        // The same open proposal is one item, however often it is sent.
        for (const row of await store(tx).list('decisions', (t) => ({
          where: and(eq(t.state, 'waiting'), eq(t.author_position_id, author.id), eq(t.author_tenure, author.tenure)),
        })))
          if (row.change_json === JSON.stringify(change)) return toDecision(row);
        if (hasWithheld(evidence) || !covers(author, change, before) || !rulesAllow(rules, change, before))
          return insert(tx, author, change, reason, evidence);
        // The owner's rules already let this position decide this for its team, so nobody else is asked.
        const { decisionId } = await insert(tx, author, change, reason, evidence, undefined, rules);
        const by = 'position:' + author.id + ':' + String(author.tenure);
        await options.apply(tx, change, { reason, approvedBy: by, decisionId });
        await finish(tx, decisionId, 'applied', by, 'Within its own rules.');
        return view((await read(tx, decisionId))!);
      });
      options.changed();
      return result;
    },

    async decide(caller, input): Promise<DecisionOutcome> {
      const outcome = await connection.transaction(async (tx): Promise<DecisionOutcome> => {
        const decision = await read(tx, input.decisionId);
        if (!decision) throw new ObjectiveBookError({ fault: 'decision-missing' });
        if (decision.state !== 'waiting') return { state: 'closed', decision: view(decision) };
        const position = caller === 'owner' ? undefined : options.holder(caller);
        if (position) {
          // While everything is paused only the owner decides.
          if ((await effectiveRules(tx, position)).paused) throw new ObjectiveBookError({ fault: 'paused' });
          const asked = decision.asked;
          const authorSeat = seatedAuthor(decision);
          if (
            asked?.positionId !== position.id ||
            asked.tenure !== position.tenure ||
            authorSeat?.holderSessionId === position.holderSessionId
          )
            throw new ObjectiveBookError({ fault: 'not-allowed', detail: 'This decision is not waiting for you.' });
        }
        const stale = await staleness(tx, decision);
        if (stale !== undefined || decision.digest !== input.digest || decision.itemRevision !== input.itemRevision) {
          if (stale === undefined) throw new ObjectiveBookError({ fault: 'changed' });
          const next = await replace(tx, decision, stale, decision.basis.passed);
          return { state: 'replaced', reason: stale, ...(next === undefined ? {} : { next }) };
        }
        const by = position ? 'position:' + position.id + ':' + String(position.tenure) : 'owner';
        if (input.answer === 'decline') {
          await finish(tx, decision.decisionId, 'declined', by, input.reason ?? '');
          return { state: 'declined', decision: view((await read(tx, decision.decisionId))!) };
        }
        await options.apply(tx, decision.change, {
          reason: decision.reason,
          approvedBy: by,
          decisionId: decision.decisionId,
        });
        await finish(tx, decision.decisionId, 'applied', by, input.reason ?? '');
        return { state: 'applied', decision: view((await read(tx, decision.decisionId))!) };
      });
      options.changed();
      return outcome;
    },

    async withdraw(caller, decisionId, reason) {
      await connection.transaction(async (tx) => {
        const position = options.holder(caller);
        const decision = await read(tx, decisionId);
        if (!decision || decision.state !== 'waiting') throw new ObjectiveBookError({ fault: 'decision-missing' });
        if (decision.author.positionId !== position.id || decision.author.tenure !== position.tenure)
          throw new ObjectiveBookError({ fault: 'not-allowed' });
        await finish(tx, decisionId, 'cancelled', 'position:' + position.id + ':' + String(position.tenure), reason);
      });
      options.changed();
    },

    async waitingFor(positionId) {
      const rows = await store(connection).list('decisions', (t) => ({
        where: and(
          eq(t.state, 'waiting'),
          positionId === undefined ? isNull(t.asked_position_id) : eq(t.asked_position_id, positionId),
        ),
        order: [t.asked_at, t.decision_id],
      }));
      return rows.map(toDecision);
    },

    async read(decisionId) {
      const row = await store(connection).first('decisions', (t) => ({ where: eq(t.decision_id, decisionId) }));
      return row && toDecision(row);
    },

    async nextMoveUp() {
      const row = await store(connection).first('decisions', (t) => ({
        where: and(eq(t.state, 'waiting'), isNotNull(t.moves_up_at)),
        order: [t.moves_up_at],
      }));
      return row?.moves_up_at === null || row?.moves_up_at === undefined ? undefined : Number(row.moves_up_at);
    },

    async refresh() {
      const rows = await store(connection).list('decisions', (t) => ({
        where: eq(t.state, 'waiting'),
        order: [t.asked_at, t.decision_id],
      }));
      let moved = 0;
      const failures: unknown[] = [];
      for (const { decision_id } of rows) {
        // One transaction each, so one damaged item never blocks the others.
        const check = connection.transaction(async (tx) => {
          const decision = await read(tx, decision_id);
          if (decision?.state !== 'waiting') return false;
          const stale = await staleness(tx, decision);
          if (stale !== undefined) {
            await replace(tx, decision, stale, decision.basis.passed);
            return true;
          }
          if (decision.asked === undefined || decision.movesUpAt === undefined || now() < decision.movesUpAt)
            return false;
          await replace(tx, decision, 'Nobody answered in time, so it moved up.', [
            ...decision.basis.passed,
            decision.asked.positionId,
          ]);
          return true;
        });
        try {
          if (await check) moved += 1;
        } catch (error) {
          failures.push(error);
        }
      }
      if (moved > 0) options.changed();
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Some decisions could not be checked.');
      return moved;
    },
  };
}
