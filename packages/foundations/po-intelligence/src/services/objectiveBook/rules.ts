import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, desc, eq } from 'drizzle-orm';
import { Check } from 'typebox/value';

import { ObjectiveBookError, ObjectiveRevisionError } from '../../dataTypes/objectiveBookErrors';
import { type ObjectiveRules, ObjectiveRulesSchema } from '../../schemas/objectiveRules';
import { store } from '../storage';
import { ORGANIZATION_ID } from './reference';
import type { ObjectiveOwnerType } from './type';

export interface RuleScope {
  readonly scopeType: ObjectiveOwnerType;
  readonly scopeId: string;
}

export interface SavedRules {
  readonly scope: RuleScope;
  readonly revision: number;
  readonly rules: ObjectiveRules;
}

/** What applies to one position, and the exact revisions it came from, so a decision notices any change. */
export interface EffectiveRules {
  readonly mayAssign: boolean;
  readonly targetChange?: { readonly raisePercent: number; readonly lowerPercent: number };
  readonly report?: NonNullable<ObjectiveRules['report']>;
  /** When the owner saved the rules that hold this schedule. */
  readonly reportSince?: number;
  readonly alerts: readonly NonNullable<ObjectiveRules['alerts']>[number][];
  readonly moveUpAfterHours: number;
  readonly paused: boolean;
  readonly basis: readonly (readonly [string, string, number])[];
}

const DEFAULT_MOVE_UP_HOURS = 24;

export async function readRules(db: ScopedPoDbTransaction, scope: RuleScope): Promise<SavedRules> {
  const row = await store(db).first('rules', (t) => ({
    where: and(eq(t.scope_type, scope.scopeType), eq(t.scope_id, scope.scopeId)),
    order: [desc(t.revision)],
  }));
  if (!row) return { scope, revision: 0, rules: {} };
  const rules: unknown = JSON.parse(row.rules_json);
  // Rules this version cannot read grant nothing.
  if (!Check(ObjectiveRulesSchema, rules)) return { scope, revision: Number(row.revision), rules: {} };
  return { scope, revision: Number(row.revision), rules };
}

/** The caller must already have proved that the host owner made this change. Every revision is kept. */
export async function writeRules(
  tx: ScopedPoDbTransaction,
  scope: RuleScope,
  expectedRevision: number,
  rules: ObjectiveRules,
  now: number,
): Promise<SavedRules> {
  if (!Check(ObjectiveRulesSchema, rules))
    throw new ObjectiveBookError({ fault: 'invalid', detail: 'These rules are not valid.' });
  if (rules.paused !== undefined && scope.scopeType !== 'organization')
    throw new ObjectiveBookError({ fault: 'invalid', detail: 'Only the whole organization can be paused.' });
  if (scope.scopeType === 'organization' && scope.scopeId !== ORGANIZATION_ID)
    throw new ObjectiveBookError({ fault: 'invalid', detail: 'This organization does not exist.' });
  const fed = (rules.metrics ?? []).map(({ objectiveId }) => objectiveId);
  if (new Set(fed).size !== fed.length)
    throw new ObjectiveBookError({ fault: 'invalid', detail: 'An objective takes its number from one source only.' });
  if (rules.report !== undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: rules.report.timeZone });
    } catch {
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'The report time zone is not known.' });
    }
  }
  const current = await readRules(tx, scope);
  if (current.revision !== expectedRevision) throw new ObjectiveRevisionError({ current: current.revision });
  await store(tx).insert('rules', {
    scope_type: scope.scopeType,
    scope_id: scope.scopeId,
    revision: current.revision + 1,
    rules_json: JSON.stringify(rules),
    approved_by: 'owner',
    created_at: now,
  });
  return { scope, revision: current.revision + 1, rules };
}

/** The closest scope that sets a rule wins, rule by rule. */
export async function effectiveRules(
  db: ScopedPoDbTransaction,
  position: Pick<PoPosition, 'id' | 'workspaceId'>,
): Promise<EffectiveRules> {
  const saved = [
    await readRules(db, { scopeType: 'position', scopeId: position.id }),
    await readRules(db, { scopeType: 'workspace', scopeId: position.workspaceId }),
    await readRules(db, { scopeType: 'organization', scopeId: ORGANIZATION_ID }),
  ];
  const first = <K extends keyof ObjectiveRules>(name: K): ObjectiveRules[K] | undefined =>
    saved.find(({ rules }) => rules[name] !== undefined)?.rules[name];
  const targetChange = first('targetChange');
  const report = first('report');
  const reporting = saved.find(({ rules }) => rules.report !== undefined);
  const since =
    reporting &&
    (await store(db).first('rules', (t) => ({
      where: and(
        eq(t.scope_type, reporting.scope.scopeType),
        eq(t.scope_id, reporting.scope.scopeId),
        eq(t.revision, reporting.revision),
      ),
    })));
  return {
    mayAssign: first('mayAssign') ?? false,
    ...(targetChange === undefined ? {} : { targetChange }),
    ...(report === undefined ? {} : { report }),
    ...(since === undefined ? {} : { reportSince: Number(since.created_at) }),
    alerts: first('alerts') ?? [],
    moveUpAfterHours: first('moveUpAfterHours') ?? DEFAULT_MOVE_UP_HOURS,
    paused: saved[2]!.rules.paused ?? false,
    basis: saved.map(({ scope, revision }) => [scope.scopeType, scope.scopeId, revision] as const),
  };
}

export interface ReviewRules {
  readonly on: boolean;
  /** When reviews last started here, so days before that are never called missed. */
  readonly since: number;
  readonly timeZone?: string;
}

/** Whether a position reviews its days. A paused organization reviews nothing. */
export async function reviewRules(
  db: ScopedPoDbTransaction,
  position: Pick<PoPosition, 'id' | 'workspaceId'>,
): Promise<ReviewRules> {
  const scopes: readonly (readonly [ObjectiveOwnerType, string])[] = [
    ['position', position.id],
    ['workspace', position.workspaceId],
    ['organization', ORGANIZATION_ID],
  ];
  const history: { readonly level: number; readonly rules: ObjectiveRules; readonly at: number }[] = [];
  for (const [level, scope] of scopes.entries()) {
    const rows = await store(db).list('rules', (t) => ({
      where: and(eq(t.scope_type, scope[0]), eq(t.scope_id, scope[1])),
      order: [t.revision],
    }));
    for (const row of rows) {
      const rules: unknown = JSON.parse(row.rules_json);
      history.push({ level, rules: Check(ObjectiveRulesSchema, rules) ? rules : {}, at: Number(row.created_at) });
    }
  }
  const current: ObjectiveRules[] = [{}, {}, {}];
  let on = true;
  let since = 0;
  for (const { level, rules, at } of history.toSorted((a, b) => a.at - b.at)) {
    current[level] = rules;
    const next =
      (current.find(({ dailyReview }) => dailyReview !== undefined)?.dailyReview ?? true) && !current[2]!.paused;
    if (next && !on) since = at;
    on = next;
  }
  const timeZone = current.find(({ report }) => report !== undefined)?.report?.timeZone;
  return { on, since, ...(timeZone === undefined ? {} : { timeZone }) };
}
