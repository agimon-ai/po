import type { ApiClient, ApiResult, useT } from '@agimon-ai/po-core/web';

import type { routes } from '../../../types/apiRoutes';
import type {
  ObjectivesList,
  PageAlert,
  PageAuthor,
  PageChange,
  PageCorrection,
  PageDecision,
  PageDocument,
  PageDraft,
  PageKey,
  PageNumber,
  PageOwnerReason,
  PagePosition,
  PageReportRow,
  PageReportSummary,
} from '../../../types/objectivesPage';

export type Translate = ReturnType<typeof useT>;

/** Each platform creates it from its own SDK entry. */
export type ObjectivesClient = ApiClient<'host', typeof routes>['host'];

/** Which item of the page is open. It travels in the address, so a link opens the same item. */
export type PageItem =
  | { readonly kind: 'decision'; readonly decisionId: string }
  | { readonly kind: 'view'; readonly positionId: string; readonly viewId: string }
  | { readonly kind: 'report'; readonly positionId: string; readonly start: string };

export const decisionItem = (decisionId: string): string => 'decision:' + encodeURIComponent(decisionId);
export const viewItem = (positionId: string, viewId: string): string =>
  'view:' + encodeURIComponent(positionId) + ':' + encodeURIComponent(viewId);

export function parseItem(item: string | undefined): PageItem | undefined {
  const [kind, first, second, ...rest] = (item ?? '').split(':');
  if (!first || rest.length > 0) return undefined;
  try {
    if (kind === 'decision' && second === undefined) return { kind, decisionId: decodeURIComponent(first) };
    if (kind === 'view' && second)
      return { kind, positionId: decodeURIComponent(first), viewId: decodeURIComponent(second) };
    if (kind === 'report' && second && /^\d{1,15}$/u.test(second))
      return { kind, positionId: decodeURIComponent(first), start: second };
  } catch {
    // A damaged link opens the list.
  }
  return undefined;
}

/** Why nothing is shown. Unknown is never shown as empty. */
export type LoadProblem = 'offline' | 'owner-only' | 'missing' | 'unavailable' | 'failed';

/** The relay answers 502 to 504 for a computer it cannot reach. */
const unreachable = (status: number): boolean => status === 0 || (status >= 502 && status <= 504 && status !== 503);

export const problemOf = ({ status }: Pick<ApiResult<unknown>, 'status'>): LoadProblem =>
  unreachable(status) ? 'offline' : status === 403 ? 'owner-only' : status === 404 ? 'missing' : 'failed';

export const positionTitle = (positions: readonly PagePosition[], id: string): string | undefined =>
  positions.find((position) => position.id === id)?.title;

function ownerName(t: Translate, positions: readonly PagePosition[], { ownerType, ownerId }: PageKey): string {
  if (ownerType === 'organization') return t('intelligence.objectives.owner.organization', 'the organization');
  if (ownerType === 'workspace') return t('intelligence.objectives.owner.workspace', 'its workspace');
  return (
    positions.find(({ id }) => id === ownerId)?.holder?.name ??
    positionTitle(positions, ownerId) ??
    t('intelligence.objectives.owner.gone', 'a position that is no longer on the chart')
  );
}

export function authorName(t: Translate, positions: readonly PagePosition[], id: string): string {
  return positionTitle(positions, id) ?? t('intelligence.objectives.author.gone', 'A removed position');
}

/** The holder who wrote it. A replacement is never named for work an earlier holder did. */
const holderName = (positions: readonly PagePosition[], { positionId, tenure }: PageAuthor): string | undefined => {
  const holder = positions.find(({ id }) => id === positionId)?.holder;
  return holder !== undefined && holder.tenure === tenure ? holder.name : undefined;
};

/** The assistant's name, or its position's title once someone else holds it. */
export const askerName = (t: Translate, positions: readonly PagePosition[], author: PageAuthor): string =>
  holderName(positions, author) ?? authorName(t, positions, author.positionId);

/** Name and position together, for a page the assistant made. */
export function makerName(t: Translate, positions: readonly PagePosition[], author: PageAuthor): string {
  const name = holderName(positions, author);
  const title = authorName(t, positions, author.positionId);
  return name === undefined || name === title
    ? title
    : t('intelligence.objectives.author.holder', '{name}, {title}', { name, title });
}

export function decisionTitle(
  t: Translate,
  positions: readonly PagePosition[],
  { change, before }: Pick<PageDecision, 'change' | 'before'>,
): string {
  const owner = ownerName(t, positions, change.key);
  if (change.kind === 'retire')
    return t('intelligence.objectives.title.retire', 'Stop an objective of {owner}?', { owner });
  if (change.kind === 'create' || !before)
    return t('intelligence.objectives.title.create', 'Add an objective for {owner}?', { owner });
  if (change.draft.target > before.target)
    return t('intelligence.objectives.title.raise', 'Raise the target for {owner}?', { owner });
  if (change.draft.target < before.target)
    return t('intelligence.objectives.title.lower', 'Lower the target for {owner}?', { owner });
  return t('intelligence.objectives.title.change', 'Change an objective of {owner}?', { owner });
}

function when(t: Translate, { window, deadline }: PageDraft): string {
  if (!window) return t('intelligence.objectives.when.deadline', 'by {deadline}', { deadline: deadline ?? '' });
  const timeZone = window.timeZone;
  if (window.period === 'daily') return t('intelligence.objectives.when.daily', 'every day, {timeZone}', { timeZone });
  if (window.period === 'weekly')
    return t('intelligence.objectives.when.weekly', 'every week, {timeZone}', { timeZone });
  return t('intelligence.objectives.when.monthly', 'every month, {timeZone}', { timeZone });
}

const amount = (value: number, unit: string, locale: string): string =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(value) + ' ' + unit;

export interface Fact {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

const draftFacts = (
  t: Translate,
  positions: readonly PagePosition[],
  draft: PageDraft,
  locale: string,
): readonly Fact[] => [
  { id: 'measure', label: t('intelligence.objectives.fact.measure', 'What is counted'), value: draft.measure },
  {
    id: 'target',
    label: t('intelligence.objectives.fact.target', 'Target'),
    value: amount(draft.target, draft.unit, locale),
  },
  {
    id: 'start',
    label: t('intelligence.objectives.fact.start', 'Starts at'),
    value: amount(draft.startValue, draft.unit, locale),
  },
  { id: 'when', label: t('intelligence.objectives.fact.when', 'When'), value: when(t, draft) },
  {
    id: 'kind',
    label: t('intelligence.objectives.fact.kind', 'How it adds up'),
    value:
      draft.kind === 'count'
        ? t('intelligence.objectives.kind.count', 'Each result adds to the total')
        : t('intelligence.objectives.kind.level', 'Only the latest result counts'),
  },
  {
    id: 'source',
    label: t('intelligence.objectives.fact.source', 'Where the number comes from'),
    value:
      draft.numberSource === 'own'
        ? t('intelligence.objectives.source.own', 'Its own results')
        : t('intelligence.objectives.source.children', 'The objectives below it'),
  },
  { id: 'done', label: t('intelligence.objectives.fact.done', 'Done when'), value: draft.doneCondition },
  { id: 'proof', label: t('intelligence.objectives.fact.proof', 'Proof it needs'), value: draft.requiredEvidence },
  {
    id: 'parent',
    label: t('intelligence.objectives.fact.parent', 'Supports'),
    value: draft.parent
      ? draft.parent.objectiveId + ', ' + ownerName(t, positions, draft.parent)
      : t('intelligence.objectives.parent.none', 'No other objective'),
  },
];

const draftOf = (change: PageChange): PageDraft | undefined => (change.kind === 'retire' ? undefined : change.draft);

/** A target means nothing without its period, so the two are always read together. */
function targetText(t: Translate, draft: PageDraft, locale: string): string {
  const target = amount(draft.target, draft.unit, locale);
  if (!draft.window)
    return t('intelligence.objectives.target.deadline', '{amount} by {deadline}', {
      amount: target,
      deadline: draft.deadline ?? '',
    });
  if (draft.window.period === 'daily')
    return t('intelligence.objectives.target.daily', '{amount} a day', { amount: target });
  if (draft.window.period === 'weekly')
    return t('intelligence.objectives.target.weekly', '{amount} a week', { amount: target });
  return t('intelligence.objectives.target.monthly', '{amount} a month', { amount: target });
}

/** The moved number, when there is one. Everything else that changes is a fact, so nothing is approved unseen. */
export function targetMove(
  t: Translate,
  { change, before }: Pick<PageDecision, 'change' | 'before'>,
  locale: string,
): { readonly now: string; readonly next: string } | undefined {
  const draft = draftOf(change);
  if (!draft || !before || (draft.target === before.target && draft.unit === before.unit)) return undefined;
  return { now: targetText(t, before, locale), next: targetText(t, draft, locale) };
}

/** Rounded up, so a move just over the limit never reads as equal to it. */
const percent = (value: number, locale: string): string =>
  new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }).format(
    Math.ceil(Number((value * 100).toFixed(6))) / 10_000,
  );

function ownerReasonText(
  t: Translate,
  positions: readonly PagePosition[],
  reason: PageOwnerReason | undefined,
  locale: string,
): string {
  switch (reason?.kind) {
    case 'limit': {
      const values = {
        name: authorName(t, positions, reason.positionId),
        allowed: percent(reason.allowed, locale),
        asked: percent(reason.asked, locale),
      };
      return reason.direction === 'raise'
        ? t(
            'intelligence.objectives.yours.raise',
            '{name} may raise a target by up to {allowed}. This is {asked}.',
            values,
          )
        : t(
            'intelligence.objectives.yours.lower',
            '{name} may lower a target by up to {allowed}. This is {asked}.',
            values,
          );
    }
    case 'unanswered':
      return t('intelligence.objectives.yours.unanswered', '{name} was asked and did not answer in time.', {
        name: authorName(t, positions, reason.positionId),
      });
    case 'withheld':
      return t('intelligence.objectives.yours.withheld', 'Some evidence is not shared, so no assistant may decide it.');
    case 'organization':
      return t('intelligence.objectives.yours.organization', "Only you may change the organization's objectives.");
    case 'nobody':
      return t('intelligence.objectives.yours.nobody', 'No assistant above is in a position to decide it.');
    case 'rules':
      return t('intelligence.objectives.yours.rules', 'Your rules let no position decide this.');
    default:
      return t(
        'intelligence.objectives.yours',
        'No position above may decide this under your rules, or none answered in time.',
      );
  }
}

/** Who asked and when. A measure that stays the same is named here; one that changes is a fact of its own. */
export function decisionDetail(
  t: Translate,
  positions: readonly PagePosition[],
  { change, before, author, askedAt }: Pick<PageDecision, 'change' | 'before' | 'author' | 'askedAt'>,
  locale: string,
): string {
  const asked = t('intelligence.objectives.asked', 'Asked by {name} · {time}', {
    name: askerName(t, positions, author),
    time: shownTime(t, askedAt, locale),
  });
  const measure = draftOf(change)?.measure;
  return measure !== undefined && measure === before?.measure ? measure + ' · ' + asked : asked;
}

export function decisionFacts(
  t: Translate,
  positions: readonly PagePosition[],
  decision: PageDecision,
  locale: string,
): readonly Fact[] {
  const { change, before, evidence } = decision;
  const draft = draftOf(change);
  const old = new Map(before ? draftFacts(t, positions, before, locale).map(({ id, value }) => [id, value]) : []);
  const shown = draft ?? before;
  const fields = shown ? draftFacts(t, positions, shown, locale) : [];
  const changed =
    draft && before
      ? fields
          .filter(({ id, value }) => old.get(id) !== value && id !== 'target')
          .map(({ id, label, value }) => ({
            id,
            label,
            value: t('intelligence.objectives.changed', '{old}, then {next}', { old: old.get(id) ?? '', next: value }),
          }))
      : fields;
  return [
    ...changed,
    { id: 'why', label: t('intelligence.objectives.fact.why', 'Why'), value: decision.reason },
    ...(evidence.length === 0
      ? [
          {
            id: 'evidence',
            label: t('intelligence.objectives.fact.evidence', 'Evidence'),
            value: t('intelligence.objectives.evidence.none', 'None was given.'),
          },
        ]
      : evidence.map(({ ref, copy, withheld }, index) => ({
          id: 'evidence-' + String(index),
          label: t('intelligence.objectives.fact.evidence', 'Evidence'),
          value:
            withheld === undefined
              ? ref + '\n' + (copy ?? '')
              : ref +
                '\n' +
                t('intelligence.objectives.evidence.withheld', 'Not shared: {reason}', { reason: withheld }),
        }))),
    {
      id: 'affects',
      label: t('intelligence.objectives.fact.affects', 'Who it affects'),
      value: draft?.parent
        ? t('intelligence.objectives.affects.parent', '{owner}, and the objective it supports: {parent}', {
            owner: ownerName(t, positions, change.key),
            parent: draft.parent.objectiveId + ', ' + ownerName(t, positions, draft.parent),
          })
        : ownerName(t, positions, change.key),
    },
    {
      id: 'yours',
      label: t('intelligence.objectives.fact.yours', 'Why it is yours'),
      value: ownerReasonText(t, positions, decision.ownerReason, locale),
    },
    {
      id: 'undo',
      label: t('intelligence.objectives.fact.undo', 'To undo it'),
      value:
        change.kind === 'change'
          ? t('intelligence.objectives.undo.change', 'Change it back. Results already counted stay.')
          : change.kind === 'create'
            ? t('intelligence.objectives.undo.create', 'Stop the objective. Its history stays.')
            : t('intelligence.objectives.undo.retire', 'Add it again. Its history stays either way.'),
    },
  ];
}

/**
 * Where an answer stands. \`checking\` means the reply was lost and the computer is being asked what it saved.
 * \`unknown\` means it could not be asked either, so the answer may or may not be saved.
 */
export type AnswerState =
  | 'open'
  | 'sending'
  | 'checking'
  | 'unknown'
  | 'approved'
  | 'declined'
  | 'not-sent'
  | 'not-verified'
  | 'changed';

export type Answer = 'approve' | 'decline';

/** Asks the computer what became of an answer. Only a waiting item with the same content may be sent again. */
export async function checkAnswer(
  client: Pick<ObjectivesClient, 'decision'>,
  { decisionId, digest }: Pick<PageDecision, 'decisionId' | 'digest'>,
): Promise<AnswerState> {
  const found = await client.decision({ params: { id: decisionId } });
  if (!found.ok) return found.status === 404 ? 'changed' : 'unknown';
  const { state, digest: current } = found.data.decision;
  if (state === 'applied') return 'approved';
  if (state === 'declined') return 'declined';
  return state === 'waiting' && current === digest ? 'not-sent' : 'changed';
}

export async function sendAnswer(
  client: Pick<ObjectivesClient, 'answer' | 'decision'>,
  decision: Pick<PageDecision, 'decisionId' | 'digest' | 'itemRevision'>,
  answer: Answer,
  onLost: () => void = () => undefined,
): Promise<AnswerState> {
  const sent = await client.answer({
    params: { id: decision.decisionId },
    headers: { 'if-match': '"' + decision.digest + '"' },
    body: { itemRevision: decision.itemRevision, answer },
  });
  if (sent.ok) return answer === 'approve' ? 'approved' : 'declined';
  if (sent.status === 401 || sent.status === 403) return 'not-verified';
  if (sent.status === 412 || sent.status === 404) return 'changed';
  onLost();
  return checkAnswer(client, decision);
}

/** \`target\` is the new target of an approved change, when it moved. */
export function answerNote(t: Translate, state: AnswerState, target?: string): string {
  switch (state) {
    case 'open':
      return t('intelligence.objectives.note.open', 'No answer changes nothing. It waits here until you decide.');
    case 'sending':
      return t('intelligence.objectives.note.sending', 'Sending your answer.');
    case 'checking':
      return t(
        'intelligence.objectives.note.checking',
        'The reply was lost. Checking your computer before you try again.',
      );
    case 'unknown':
      return t(
        'intelligence.objectives.note.unknown',
        'The reply was lost, so your answer may already be saved. Check your computer before you try again.',
      );
    case 'approved':
      return target === undefined
        ? t('intelligence.objectives.note.approved', 'Approved. The change is saved.')
        : t('intelligence.objectives.note.approvedTarget', 'Approved. The target is now {target}.', { target });
    case 'declined':
      return t('intelligence.objectives.note.declined', 'Declined. Nothing was changed.');
    case 'not-sent':
      return t('intelligence.objectives.note.notSent', 'Not sent. Nothing was changed.');
    case 'not-verified':
      return t('intelligence.objectives.note.notVerified', 'Your device was not verified. Nothing was changed.');
    case 'changed':
      return t(
        'intelligence.objectives.note.changed',
        'This decision changed, so your answer was not used. Go back to see what waits now.',
      );
  }
}

/** Where a correction stands. Sending the same one again is safe: the computer saves it once. */
export type CorrectionState = 'open' | 'sending' | 'sent' | 'not-sent' | 'not-verified' | 'changed';

export interface SentCorrection {
  readonly state: CorrectionState;
  readonly saved?: PageCorrection;
}

export async function sendCorrection(
  client: Pick<ObjectivesClient, 'correct'>,
  { positionId, viewId, version }: Pick<PageDocument, 'positionId' | 'viewId' | 'version'>,
  body: Pick<PageCorrection, 'correctionId' | 'text'>,
): Promise<SentCorrection> {
  const sent = await client.correct({ params: { positionId, viewId }, body: { ...body, version } });
  if (sent.ok) return { state: 'sent', saved: sent.data };
  if (sent.status === 401 || sent.status === 403) return { state: 'not-verified' };
  return { state: sent.status === 404 ? 'changed' : 'not-sent' };
}

export function correctionNote(t: Translate, state: CorrectionState): string | undefined {
  switch (state) {
    case 'open':
    case 'sending':
      return undefined;
    case 'sent':
      return t('intelligence.objectives.correction.sent', 'Sent. It stays open until it is answered.');
    case 'not-sent':
      return t(
        'intelligence.objectives.correction.notSent',
        'No reply from your computer. Try again, it is saved only once.',
      );
    case 'not-verified':
      return t('intelligence.objectives.correction.notVerified', 'Your device was not verified. Nothing was sent.');
    case 'changed':
      return t(
        'intelligence.objectives.correction.changed',
        'This page changed or was removed. Open it again before you correct it.',
      );
  }
}

/** Who answered, or who still has to. An answer names its own author, never a replacement. */
export function correctionStatus(
  t: Translate,
  positions: readonly PagePosition[],
  positionId: string,
  { answer }: PageCorrection,
): string {
  if (answer)
    return t('intelligence.objectives.correction.answered', '{name} answered', {
      name: askerName(t, positions, { positionId, tenure: answer.tenure }),
    });
  const name = positions.find(({ id }) => id === positionId)?.holder?.name ?? authorName(t, positions, positionId);
  return t('intelligence.objectives.correction.waiting', 'Waiting for {name} to answer', { name });
}

export function problemText(t: Translate, problem: LoadProblem): { readonly title: string; readonly detail: string } {
  switch (problem) {
    case 'offline':
      return {
        title: t('intelligence.objectives.problem.offline', 'This computer is offline'),
        detail: t('intelligence.objectives.problem.offline.detail', 'Objectives open again when it is back.'),
      };
    case 'owner-only':
      return {
        title: t('intelligence.objectives.problem.owner', 'Only the owner can see this'),
        detail: t('intelligence.objectives.problem.owner.detail', 'Objectives hold business results of this computer.'),
      };
    case 'unavailable':
      return {
        title: t('intelligence.objectives.problem.unavailable', 'Objectives are not available here'),
        detail: t('intelligence.objectives.problem.unavailable.detail', 'They work on a computer that runs Po.'),
      };
    case 'missing':
      return {
        title: t('intelligence.objectives.problem.missing', 'This is no longer here'),
        detail: t('intelligence.objectives.problem.missing.detail', 'It was removed or replaced.'),
      };
    case 'failed':
      return {
        title: t('intelligence.objectives.problem.failed', "Couldn't load objectives"),
        detail: t('intelligence.objectives.problem.failed.detail', 'Nothing was changed.'),
      };
  }
}

const DAY_MS = 86_400_000;

/** The approved short form: today, yesterday, a weekday within the week, then the date. */
export function shownTime(t: Translate, at: number, locale: string, now: number = Date.now()): string {
  const midnight = (value: number) => new Date(value).setHours(0, 0, 0, 0);
  // Rounded, because a day that changes the clocks is not 24 hours long.
  const days = Math.round((midnight(now) - midnight(at)) / DAY_MS);
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...options }).format(at);
  if (days === 0) return t('intelligence.objectives.time.today', 'Today {time}', { time: format({}) });
  if (days === 1) return t('intelligence.objectives.time.yesterday', 'Yesterday {time}', { time: format({}) });
  return days > 1 && days < 7
    ? format({ weekday: 'long' })
    : format({ weekday: 'short', day: 'numeric', month: 'short' });
}

export const reportItem = ({ positionId, start }: Pick<PageReportSummary, 'positionId' | 'start'>): string =>
  'report:' + encodeURIComponent(positionId) + ':' + start;

const nameNow = (t: Translate, positions: readonly PagePosition[], id: string): string =>
  positions.find((position) => position.id === id)?.holder?.name ?? authorName(t, positions, id);

export function numberText(t: Translate, { measure, unit, target, value }: PageNumber, locale: string): string {
  const vars = { measure, target: amount(target, unit, locale) };
  return value === undefined
    ? t('intelligence.objectives.number.unknown', '{measure}: no proven number, target {target}', vars)
    : t('intelligence.objectives.number.known', '{measure}: {value} of {target}', {
        ...vars,
        value: new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(value),
      });
}

function alertTitle(t: Translate, kind: PageAlert['kind'], name: string): string {
  if (kind === 'blocked') return t('intelligence.objectives.alert.blocked', '{name} is blocked', { name });
  if (kind === 'falling') return t('intelligence.objectives.alert.falling', '{name} is falling behind', { name });
  return t('intelligence.objectives.alert.missed', '{name} missed a target', { name });
}

/** The last day it covers, not the moment it ended. */
export function reportPeriod({ start, end, timeZone }: Omit<PageReportSummary, 'positionId'>, locale: string): string {
  const day = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone });
  return day.formatRange(start, end - 1);
}

/** Who is blocked, why, and where it was raised. Its text was written by an assistant. */
export interface BlockedLine {
  readonly name: string;
  readonly action: string;
  readonly time: string;
  readonly impact?: string;
  readonly facts: readonly { readonly id: string; readonly label: string; readonly value: string }[];
  readonly sessionId?: string;
}

function blockedLine(t: Translate, alert: PageAlert, name: string, locale: string): BlockedLine {
  const { action, impact, decision, since, sessionId } = alert;
  return {
    name,
    action: action ?? alertTitle(t, 'blocked', name),
    time: shownTime(t, since, locale),
    ...(impact ? { impact } : {}),
    facts: [
      ...(impact
        ? [{ id: 'impact', label: t('intelligence.objectives.blocked.impact', 'Impact'), value: impact }]
        : []),
      ...(decision
        ? [
            {
              id: 'needed',
              label: t('intelligence.objectives.blocked.needed', 'Needed to continue'),
              value: decision,
            },
          ]
        : []),
    ],
    ...(sessionId ? { sessionId } : {}),
  };
}

export interface ListLine {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly badge?: { readonly text: string; readonly tone: 'magenta' | 'yellow' };
  /** What a tap opens. An alert says everything it knows, so it opens nothing. */
  readonly item?: string;
  /** Set on a block, which is drawn as a card. */
  readonly blocked?: BlockedLine;
}

export interface ListSection {
  readonly key: string;
  readonly heading: string;
  readonly lines: readonly ListLine[];
}

/** What needs the owner first, by team, then what they asked to hear about, then what they can read. */
export function listSections(t: Translate, list: ObjectivesList, locale: string): readonly ListSection[] {
  const { positions, decisions, views, alerts = [], reports = [] } = list;
  const teams = new Map<string, { name: string | undefined; lines: ListLine[] }>();
  for (const decision of decisions) {
    const place = positions.find(({ id }) => id === decision.author.positionId);
    const team = teams.get(place?.workspaceId ?? '') ?? { name: place?.workspaceName, lines: [] };
    teams.set(place?.workspaceId ?? '', team);
    team.lines.push({
      key: decision.decisionId,
      title: decisionTitle(t, positions, decision),
      detail: t('intelligence.objectives.asked', 'Asked by {name} · {time}', {
        name: askerName(t, positions, decision.author),
        time: shownTime(t, decision.askedAt, locale),
      }),
      badge: { text: t('intelligence.objectives.needsYou', 'Needs you'), tone: 'magenta' },
      item: decisionItem(decision.decisionId),
    });
  }
  const sections: ListSection[] = [...teams].map(([id, { name, lines }]) => ({
    key: 'decisions:' + id,
    heading:
      name === undefined
        ? t('intelligence.objectives.section.decisions', 'Decisions')
        : t('intelligence.objectives.section.teamDecisions', 'Decisions · {team}', { team: name }),
    lines,
  }));
  const badges = {
    blocked: t('intelligence.objectives.health.blocked', 'Blocked'),
    falling: t('intelligence.objectives.health.falling', 'Falling'),
    missed: t('intelligence.objectives.health.missed', 'Missed'),
  };
  sections.push(
    {
      key: 'blocked',
      heading: badges.blocked,
      lines: alerts
        .filter(({ kind }) => kind === 'blocked')
        .map((alert) => {
          const blocked = blockedLine(t, alert, nameNow(t, positions, alert.positionId), locale);
          return {
            key: alert.alertId,
            title: blocked.name,
            detail: blocked.action,
            badge: { text: badges.blocked, tone: 'yellow' },
            blocked,
          };
        }),
    },
    {
      key: 'alerts',
      heading: t('intelligence.objectives.section.alerts', 'Alerts'),
      lines: alerts
        .filter(({ kind }) => kind !== 'blocked')
        .map(({ alertId, positionId, kind, since, action, number }) => ({
          key: alertId,
          title: alertTitle(t, kind, nameNow(t, positions, positionId)),
          detail: [action ?? (number && numberText(t, number, locale)), shownTime(t, since, locale)]
            .filter(Boolean)
            .join(' · '),
          badge: { text: badges[kind], tone: 'yellow' },
        })),
    },
    {
      key: 'reports',
      heading: t('intelligence.objectives.section.reports', 'Reports'),
      lines: reports.map((report) => ({
        key: reportItem(report),
        title: authorName(t, positions, report.positionId),
        detail: reportPeriod(report, locale),
        item: reportItem(report),
      })),
    },
    {
      key: 'pages',
      heading: t('intelligence.objectives.section.pages', 'Pages'),
      lines: views.map(({ positionId, tenure, viewId, title, createdAt }) => ({
        key: viewItem(positionId, viewId),
        title,
        detail: makerName(t, positions, { positionId, tenure }) + ' · ' + shownTime(t, createdAt, locale),
        item: viewItem(positionId, viewId),
      })),
    },
  );
  return sections.filter(({ lines }) => lines.length > 0);
}

/** What one position's part of a report says, and how it is doing. */
export function reportLine(t: Translate, positions: readonly PagePosition[], row: PageReportRow, locale: string) {
  const healths = {
    blocked: { text: t('intelligence.objectives.health.blocked', 'Blocked'), tone: 'yellow' },
    falling: { text: t('intelligence.objectives.health.falling', 'Falling'), tone: 'yellow' },
    unknown: { text: t('intelligence.objectives.health.unknown', 'Needs a number'), tone: 'neutral' },
    steady: { text: t('intelligence.objectives.health.steady', 'On track'), tone: 'green' },
  } as const;
  const name = nameNow(t, positions, row.positionId);
  return {
    title:
      name === row.title || !positions.some(({ id }) => id === row.positionId) ? row.title : name + ', ' + row.title,
    numbers: row.numbers.map((number) => numberText(t, number, locale)),
    badge: healths[row.health],
  };
}
