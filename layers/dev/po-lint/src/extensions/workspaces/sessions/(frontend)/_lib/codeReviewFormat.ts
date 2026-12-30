import type { CodeReviewFindingView, CodeReviewRequestKind, CodeReviewView } from '../../../../../types/webCodeReview';

type ReviewTranslator = (key: string, message: string, values?: Readonly<Record<string, string | number>>) => string;
const english: ReviewTranslator = (_key, message, values) =>
  message.replace(/\{(\w+)\}/g, (match, key: string) => String(values?.[key] ?? match));

export function plural(
  count: number,
  noun: 'file' | 'error' | 'warning' | 'finding',
  t: ReviewTranslator = english,
): string {
  switch (noun) {
    case 'file':
      return count === 1
        ? t('lint.ui.file', '{count} file', { count })
        : t('lint.ui.files', '{count} files', { count });
    case 'error':
      return count === 1
        ? t('lint.ui.error', '{count} error', { count })
        : t('lint.ui.errors', '{count} errors', { count });
    case 'warning':
      return count === 1
        ? t('lint.ui.warning', '{count} warning', { count })
        : t('lint.ui.warnings', '{count} warnings', { count });
    case 'finding':
      return count === 1
        ? t('lint.ui.finding', '{count} finding', { count })
        : t('lint.ui.findings', '{count} findings', { count });
  }
}

/** A short running time: seconds, then minutes, then hours. */
export function duration(milliseconds: number, t: ReviewTranslator = english): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return t('lint.ui.s', '{count}s', { count: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('lint.ui.m', '{count}m', { count: minutes });
  return t('lint.ui.h', '{count}h', { count: Math.floor(minutes / 60) });
}

export function ago(timestamp: number, now: number, t: ReviewTranslator = english): string {
  return now - timestamp < 1000
    ? t('lint.ui.justNow', 'just now')
    : t('lint.ui.ago', '{duration} ago', { duration: duration(now - timestamp, t) });
}

export interface CodeReviewCounts {
  errors: number;
  /** Errors still waiting for the agent to settle before Po sends them. */
  queued: number;
  /** Warnings nobody has asked Po about yet. */
  held: number;
  requested: number;
  /** Held warnings the person can still pick; changed lines are held but not pickable. */
  selectable: number;
}

export function countFindings(view: CodeReviewView): CodeReviewCounts {
  const counts: CodeReviewCounts = { errors: 0, queued: 0, held: 0, requested: 0, selectable: 0 };
  for (const finding of view.findings) {
    if (finding.severity === 'error') {
      counts.errors += 1;
      if (finding.delivery === 'queued') counts.queued += 1;
    } else if (finding.delivery === 'requested') counts.requested += 1;
    else counts.held += 1;
    if (isSelectable(finding)) counts.selectable += 1;
  }
  return counts;
}

export type CodeReviewSheetTab = 'warnings' | 'errors';

/** A row's delivery note; a queued error says why it has not gone yet. */
export function deliveryNote(
  finding: CodeReviewFindingView,
  view: CodeReviewView,
  t: ReviewTranslator = english,
): string | undefined {
  if (finding.delivery === 'requested') return t('lint.ui.askedPo', 'Asked Po');
  if (finding.delivery === 'sent') return t('lint.ui.sentToPo_68181', 'Sent to Po');
  if (finding.delivery !== 'queued') return undefined;
  if (view.followUpsPaused) return t('lint.ui.pausedAfter3AutomaticFollowUps', 'Paused after 3 automatic follow-ups');
  if (view.reviewer === 'disabled') return t('lint.ui.codeReviewDisabled', 'Code review is off.');
  if (view.reviewer === 'unavailable') return t('lint.ui.waitingForAReviewAgent', 'Waiting for a review agent');
  return t('lint.ui.sentWhenTheAgentSettles_17494', 'Sent when the agent settles');
}

/** The line under the tabs. `calm` is false when errors are not going to Po on their own. */
export function tabGuidance(
  view: CodeReviewView,
  tab: CodeReviewSheetTab,
  t: ReviewTranslator = english,
): { text: string; calm: boolean } {
  if (view.followUpsPaused)
    return {
      text: t(
        'lint.ui.poPausedAutomaticFollowUpsSendErrors',
        "Po paused automatic follow-ups after 3 in a row. Send errors when you're ready.",
      ),
      calm: false,
    };
  if (view.reviewer === 'disabled')
    return { text: t('lint.ui.codeReviewDisabled', 'Code review is off.'), calm: false };
  if (view.reviewer === 'unavailable')
    return {
      text: t(
        'lint.ui.noReviewAgentIsBoundErrorsNotSent',
        'No review agent is bound, so errors are not sent automatically.',
      ),
      calm: false,
    };
  return {
    text:
      tab === 'warnings'
        ? t(
            'lint.ui.errorsGoToPoAutomaticallyPickTheWarnings',
            'Errors go to Po automatically. Pick the warnings you want handled.',
          )
        : t(
            'lint.ui.poFixesErrorsOnItsOwnChangeA',
            'Po fixes errors on its own. Change a rule if one does not fit how you work.',
          ),
    calm: true,
  };
}

/** A rules request waiting for Send: the keys and rules as they were when it opened. */
export interface PendingRule {
  keys: string[];
  ruleIds: string[];
}

/** The rules request for some findings, its rules in first-seen order. */
export function pendingRuleFor(findings: readonly CodeReviewFindingView[]): PendingRule {
  return {
    keys: findings.map((finding) => finding.key),
    ruleIds: [...new Set(findings.map((finding) => finding.ruleId))],
  };
}

/** The question a pending rules request asks before Send. */
export function pendingRuleText(rule: PendingRule, t: ReviewTranslator = english): string {
  const findings = plural(rule.keys.length, 'finding', t);
  return rule.ruleIds.length === 1
    ? t('lint.ui.askPoToChangeRuleForConfirm', 'Ask Po to change {rule} for {findings}?', {
        rule: rule.ruleIds[0]!,
        findings,
      })
    : t('lint.ui.askPoToUpdateRulesForConfirm', 'Ask Po to update {rules} for {findings}?', {
        rules: t('lint.ui.rulesCount', '{count} rules', { count: rule.ruleIds.length }),
        findings,
      });
}

/** The tab the sheet opens on, decided once: Errors when paused or when there is no warning to pick. */
export function openingTab(view: CodeReviewView, counts: CodeReviewCounts = countFindings(view)): CodeReviewSheetTab {
  return view.followUpsPaused || (counts.errors > 0 && counts.selectable === 0) ? 'errors' : 'warnings';
}

export interface RuleGroup {
  ruleId: string;
  findings: CodeReviewFindingView[];
}

/** Findings grouped by the rule that raised them, the busiest rule first. */
export function groupByRule(findings: CodeReviewFindingView[]): RuleGroup[] {
  const groups = new Map<string, CodeReviewFindingView[]>();
  for (const finding of findings) groups.set(finding.ruleId, [...(groups.get(finding.ruleId) ?? []), finding]);
  return [...groups]
    .map(([ruleId, items]) => ({ ruleId, findings: items }))
    .sort((left, right) => right.findings.length - left.findings.length || left.ruleId.localeCompare(right.ruleId));
}

/** A warning the person can still pick: not asked about yet, and its line still reads as reviewed. */
export function isSelectable(finding: CodeReviewFindingView): boolean {
  return finding.severity === 'warn' && finding.delivery === 'held' && finding.changed !== true;
}

export function location(finding: CodeReviewFindingView): string {
  return finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
}

/** A location in three parts, so a long folder or filename can truncate while `:line` stays visible. */
export function splitPath(finding: CodeReviewFindingView): { folder: string; name: string; line: string } {
  const cut = finding.path.lastIndexOf('/') + 1;
  return {
    folder: finding.path.slice(0, cut),
    name: finding.path.slice(cut),
    line: finding.line === undefined ? '' : `:${finding.line}`,
  };
}

/** What Po accepted, in the server's own count: a partial request says so before the rule wording. */
export function receiptText(
  kind: CodeReviewRequestKind,
  total: number,
  requested: number,
  ruleIds: readonly string[],
  t: ReviewTranslator = english,
): string {
  if (requested < total)
    return t(
      'lint.ui.poReceivedOfTheRestChanged',
      'Po received {count} of {total}. The rest changed since the review.',
      {
        count: requested,
        total,
      },
    );
  const counted = plural(requested, 'finding', t);
  if (kind === 'rules' && ruleIds.length === 1)
    return t('lint.ui.askedPoToChangeRuleFor', 'Asked Po to change {rule} for {findings}', {
      rule: ruleIds[0]!,
      findings: counted,
    });
  if (kind === 'rules')
    return t('lint.ui.askedPoToUpdateRulesFor', 'Asked Po to update {rules} for {findings}', {
      rules: t('lint.ui.rulesCount', '{count} rules', { count: ruleIds.length }),
      findings: counted,
    });
  return t('lint.ui.sentToPoFindings', 'Sent to Po: {findings}', { findings: counted });
}
