import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import type { ObjectiveRules } from '../../schemas/objectiveRules';
import type { SavedRules } from '../objectiveBook/rules';
import type {
  BookObjective,
  ObjectiveChange,
  ObjectiveDraft,
  ObjectiveKey,
  UnconfirmedResult,
} from '../objectiveBook/type';

type Titles = Pick<PoPositionsService, 'list'> | undefined;

export function ownerName(positions: Titles, type: ObjectiveKey['ownerType'], id: string): string {
  if (type === 'organization') return 'Whole organization';
  if (type === 'workspace') return 'Workspace ' + id;
  const title = positions?.list().find((position) => position.id === id)?.title;
  return title === undefined ? 'Position ' + id : title + ' [' + id + ']';
}

const parentName = (positions: Titles, parent: ObjectiveKey | undefined): string =>
  parent === undefined ? 'none' : parent.objectiveId + ' of ' + ownerName(positions, parent.ownerType, parent.ownerId);

const fields = (positions: Titles, draft: ObjectiveDraft): readonly (readonly [string, string])[] => [
  ['measure', draft.measure],
  ['target', String(draft.target) + ' ' + draft.unit],
  ['starts at', String(draft.startValue)],
  ['adds up', draft.kind === 'count' ? 'yes, unique results' : 'no, latest reading'],
  ['number from', draft.numberSource === 'own' ? 'its own results' : 'its children'],
  ['when', draft.window === undefined ? 'by ' + draft.deadline : draft.window.period + ', ' + draft.window.timeZone],
  ['done when', draft.doneCondition],
  ['evidence', draft.requiredEvidence],
  ['supports', parentName(positions, draft.parent)],
];

/** One change in full: every field of a new objective, and before and after for a changed one. */
export function renderChange(
  positions: Titles,
  change: ObjectiveChange,
  before: BookObjective | undefined,
): readonly string[] {
  const { ownerType, ownerId, objectiveId } = change.key;
  const name = objectiveId + ' of ' + ownerName(positions, ownerType, ownerId);
  if (change.kind === 'retire') return ['Retire ' + name + '. Its history stays and it takes no new results.'];
  const after = fields(positions, change.draft);
  if (change.kind === 'create' || before === undefined)
    return ['New: ' + name, ...after.map(([label, value]) => '    ' + label + ': ' + value)];
  const old = new Map(fields(positions, before));
  const changed = after.filter(([label, value]) => old.get(label) !== value);
  return [
    'Change ' + name,
    ...(changed.length === 0
      ? ['    nothing changes']
      : changed.map(([label, value]) => '    ' + label + ': ' + old.get(label)! + ' -> ' + value)),
  ];
}

/** One result with its period in the timezone of its objective. The end is shown as the last day it covers. */
export function renderResult(result: UnconfirmedResult, metric: string | undefined): readonly string[] {
  const { reading, measure, unit, timeZone } = result;
  const day = (at: number) => new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(at);
  return [
    measure + ': ' + String(reading.amount) + ' ' + unit,
    '    objective: ' + reading.key.objectiveId,
    '    period: ' + day(reading.period.start) + ' to ' + day(reading.period.end - 1) + ', ' + timeZone,
    '    ' + (reading.proof === 'entered' ? 'entered by a person' : 'claimed by an assistant'),
    '    ' + (metric === undefined ? 'evidence: ' + reading.evidenceKey : 'read from: ' + metric),
  ];
}

const ruleFields = (rules: ObjectiveRules): readonly (readonly [string, string])[] => {
  const unset = 'not set here';
  const { targetChange, report, alerts, metrics } = rules;
  return [
    ['may assign objectives to its team', rules.mayAssign === undefined ? unset : rules.mayAssign ? 'yes' : 'no'],
    [
      'may change a target',
      targetChange === undefined
        ? unset
        : 'up to ' + String(targetChange.raisePercent) + '% up, ' + String(targetChange.lowerPercent) + '% down',
    ],
    [
      'reports',
      report === undefined ? unset : report.every + ' at ' + report.at + ' ' + report.timeZone + ' to the ' + report.to,
    ],
    ['alerts you at once', alerts === undefined ? unset : alerts.join(', ') || 'only decisions'],
    [
      'unanswered items move up after',
      rules.moveUpAfterHours === undefined ? unset : String(rules.moveUpAfterHours) + ' hours',
    ],
    [
      'business numbers shared',
      metrics
        ?.map((metric) => metric.objectiveId + ' reads ' + metric.metricId + ' from ' + metric.sourceId)
        .join('; ') || 'none',
    ],
    ['daily reviews', rules.dailyReview === undefined ? unset : rules.dailyReview ? 'on' : 'off'],
    ['paused', rules.paused === undefined ? unset : rules.paused ? 'yes' : 'no'],
  ];
};

export function renderRules(positions: Titles, before: SavedRules, after: ObjectiveRules): readonly string[] {
  const old = new Map(ruleFields(before.rules));
  const changed = ruleFields(after).filter(([label, value]) => old.get(label) !== value);
  return [
    'Rules for ' + ownerName(positions, before.scope.scopeType, before.scope.scopeId),
    ...(changed.length === 0
      ? ['    nothing changes']
      : changed.map(([label, value]) => '    ' + label + ': ' + old.get(label)! + ' -> ' + value)),
  ];
}
