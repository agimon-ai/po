import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CheckIcon,
  Checkbox,
  ChevronDownIcon,
  ChevronRightIcon,
  HashlineLines,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useRef, useState } from 'react';

import type { ReviewDetailProps } from '../../../../../../types/reviewDetail';
import type {
  CodeReviewFindingView,
  CodeReviewRequestKind,
  CodeReviewView,
} from '../../../../../../types/webCodeReview';
import {
  type CodeReviewSheetTab,
  countFindings,
  deliveryNote,
  groupByRule,
  isSelectable,
  location,
  openingTab,
  type PendingRule,
  pendingRuleFor,
  pendingRuleText,
  plural,
  receiptText,
  type RuleGroup,
  splitPath,
  tabGuidance,
} from '../../_lib/codeReviewFormat';
import { codeReview, requestCodeReview } from '../../_lib/codeReviewStore';
export type { CodeReviewSheetTab, PendingRule } from '../../_lib/codeReviewFormat';

export interface CodeReviewSheetViewProps {
  view: CodeReviewView;
  tab: CodeReviewSheetTab;
  onTabChange: (tab: CodeReviewSheetTab) => void;
  selected: ReadonlySet<string>;
  onSelectedChange: (selected: Set<string>) => void;
  /** Rule groups shown open; the rest show their header only. */
  expanded: ReadonlySet<string>;
  onToggleRule: (ruleId: string) => void;
  onAsk: (kind: CodeReviewRequestKind, keys: string[]) => void;
  /** A rules request waiting for Send, with the findings it had when it opened. */
  pendingRule?: PendingRule;
  onPendingRuleChange?: (rule: PendingRule | undefined) => void;
  /** What Po accepted from the last request. */
  receipt?: string;
  /** The person's note, sent with the next fix or rules request. */
  comment?: string;
  onCommentChange?: (comment: string) => void;
  /** A request is on its way; actions wait for it. */
  busy?: boolean;
  /** Why the last request failed, in the session's words. */
  error?: string;
  /** False only in a story that paints the sheet inline instead of through its overlay portal. */
  portal?: boolean;
  /** True when embedded inline inside another view (e.g. the Review tab) without its overlay sheet shell. */
  inline?: boolean;
  onClose?: () => void;
  /** A fuller review of a finding's file, when an installed plugin offers one. */
  review?: FindingReviewLink;
  /** Findings whose surrounding lines are shown; the rest show the flagged line only. */
  openCode?: ReadonlySet<string>;
  onToggleCode?: (key: string) => void;
}

export interface FindingReviewLink {
  label: string;
  open: (path: string) => void;
}

function CodeLine({ finding, expanded }: { finding: CodeReviewFindingView; expanded: boolean }) {
  const t = useT();
  if (finding.changed) {
    return (
      <p className="rounded-sm bg-po-deep px-2 py-1 text-sm italic text-po-dim" data-testid="code-review-changed">
        {t('lint.ui.thisLineChangedSinceTheReview', 'This line changed since the review')}
      </p>
    );
  }
  if (finding.code === undefined || finding.line === undefined) return null;
  const anchored = finding.line;
  const lines =
    expanded && finding.context
      ? finding.context.map(({ line, text }) => ({
          type: 'tagged' as const,
          value: { line, content: text, marker: line === anchored ? ('match' as const) : ('context' as const) },
        }))
      : [{ type: 'tagged' as const, value: { line: anchored, content: finding.code, marker: undefined } }];
  return (
    <HashlineLines
      className="rounded-sm bg-po-deep px-2 py-1 text-sm"
      path={finding.path}
      gutter={String(lines.at(-1)?.value.line ?? anchored).length}
      lines={lines}
      data-testid="code-review-code"
    />
  );
}

/**
 * The folder gives way first; the filename truncates only when it alone fills the row, leaving room for
 * `:line`, which never truncates. Shrink weights scale with width, so a shrinking filename would always
 * lose a sliver to an ellipsis beside a long folder.
 */
function Location({ finding }: { finding: CodeReviewFindingView }) {
  const { folder, name, line } = splitPath(finding);
  return (
    <span
      className="flex min-w-0 max-w-full rounded-sm bg-po-panel px-1.5 font-mono text-sm text-po-text"
      title={location(finding)}
      data-testid="code-review-location"
    >
      {folder ? <span className="min-w-0 truncate">{folder}</span> : null}
      <span className="max-w-[calc(100%-7ch)] shrink-0 truncate">{name}</span>
      {line ? <span className="shrink-0">{line}</span> : null}
    </span>
  );
}

function FindingRow({
  finding,
  view,
  pickable,
  checked,
  onCheckedChange,
  review,
  expanded,
  onToggleCode,
}: {
  finding: CodeReviewFindingView;
  view: CodeReviewView;
  pickable: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  review: FindingReviewLink | undefined;
  expanded: boolean;
  onToggleCode: (() => void) | undefined;
}) {
  const t = useT();
  const note = deliveryNote(finding, view, t);
  const expandable = onToggleCode !== undefined && !finding.changed && (finding.context?.length ?? 0) > 1;
  return (
    <li className="flex gap-2.5" data-testid="code-review-finding" data-delivery={finding.delivery}>
      {pickable ? (
        <Checkbox
          className="mt-0.5"
          checked={checked}
          disabled={!isSelectable(finding)}
          aria-label={t('lint.ui.pick', 'Pick {value1}', { value1: location(finding) })}
          onCheckedChange={(value) => onCheckedChange(value === true)}
        />
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <Location finding={finding} />
          {note ? (
            <span className="flex items-center gap-1 text-sm text-po-dim">
              {finding.delivery === 'sent' || finding.delivery === 'requested' ? (
                <CheckIcon aria-hidden className="size-3 text-po-green" />
              ) : null}
              {note}
            </span>
          ) : null}
        </span>
        <p className="text-base text-po-text">{finding.message}</p>
        {finding.reviewers?.length ? <span className="text-sm text-po-dim">{finding.reviewers.join(', ')}</span> : null}
        <CodeLine finding={finding} expanded={expanded} />
        {expandable || review ? (
          <span className="flex items-center gap-1">
            {expandable ? (
              <Button
                variant="ghost"
                size="xs"
                className="text-po-dim"
                aria-expanded={expanded}
                data-testid="code-review-context-toggle"
                onClick={onToggleCode}
              >
                {expanded ? t('lint.ui.lessCode', 'Less code') : t('lint.ui.moreCode', 'More code')}
              </Button>
            ) : null}
            {review ? (
              <Button
                variant="ghost"
                size="xs"
                className="text-po-dim"
                data-testid="code-review-open-review"
                onClick={() => review.open(finding.path)}
              >
                {review.label}
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
    </li>
  );
}

function RuleSection({
  group,
  view,
  pickable,
  open,
  selected,
  onToggle,
  onSelectedChange,
  onEditRule,
  busy,
  review,
  openCode,
  onToggleCode,
}: {
  group: RuleGroup;
  view: CodeReviewView;
  pickable: boolean;
  open: boolean;
  selected: ReadonlySet<string>;
  onToggle: () => void;
  onSelectedChange: (selected: Set<string>) => void;
  onEditRule: () => void;
  busy: boolean;
  review: FindingReviewLink | undefined;
  openCode: ReadonlySet<string>;
  onToggleCode: ((key: string) => void) | undefined;
}) {
  const t = useT();
  const choosable = group.findings.filter(isSelectable);
  const picked = choosable.filter((finding) => selected.has(finding.key)).length;
  const setAll = (value: boolean) => {
    const next = new Set(selected);
    for (const finding of choosable) {
      if (value) next.add(finding.key);
      else next.delete(finding.key);
    }
    onSelectedChange(next);
  };
  return (
    <section
      className="flex flex-col gap-2 border-b border-po-border-soft pb-3 last:border-b-0"
      data-testid="code-review-rule"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {pickable ? (
          <Checkbox
            checked={picked === 0 ? false : picked === choosable.length ? true : 'indeterminate'}
            disabled={choosable.length === 0}
            aria-label={t('lint.ui.pickEveryFinding', 'Pick every {value1} finding', { value1: group.ruleId })}
            onCheckedChange={(value) => setAll(value === true)}
          />
        ) : null}
        <button
          type="button"
          className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
          aria-expanded={open}
          onClick={onToggle}
        >
          <span className="truncate font-mono text-base font-semibold text-po-hi">{group.ruleId}</span>
          <span className="shrink-0 text-sm text-po-dim">{plural(group.findings.length, 'finding', t)}</span>
        </button>
        <Button variant="ghost" size="xs" className="text-po-dim" disabled={busy} onClick={onEditRule}>
          {t('lint.ui.editRule', 'Edit rule')}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={open ? t('lint.ui.collapse', 'Collapse') : t('lint.ui.expand', 'Expand')}
          onClick={onToggle}
        >
          {open ? (
            <ChevronDownIcon aria-hidden className="size-3.5 text-po-dim" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3.5 text-po-dim" />
          )}
        </Button>
      </div>
      {open ? (
        <ul className="flex flex-col gap-3 pl-6">
          {group.findings.map((finding) => (
            <FindingRow
              key={finding.key}
              finding={finding}
              view={view}
              pickable={pickable}
              review={review}
              expanded={openCode.has(finding.key)}
              onToggleCode={onToggleCode ? () => onToggleCode(finding.key) : undefined}
              checked={selected.has(finding.key)}
              onCheckedChange={(value) => {
                const next = new Set(selected);
                if (value) next.add(finding.key);
                else next.delete(finding.key);
                onSelectedChange(next);
              }}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * Every finding of the session's current reviews, by rule. Errors go to Po on
 * their own while a review agent is bound, so only warnings can be picked: the
 * person decides which are worth fixing, or that a rule itself should change.
 */
export function CodeReviewSheetView({
  view,
  tab,
  onTabChange,
  selected,
  onSelectedChange,
  expanded,
  onToggleRule,
  onAsk,
  pendingRule,
  onPendingRuleChange,
  receipt,
  busy = false,
  error,
  comment = '',
  onCommentChange,
  portal = true,
  inline = false,
  onClose,
  review,
  openCode = new Set(),
  onToggleCode,
}: CodeReviewSheetViewProps) {
  const t = useT();
  const counts = countFindings(view);
  const guidance = tabGuidance(view, tab, t);
  const warnings = view.findings.filter((finding) => finding.severity === 'warn');
  const errors = view.findings.filter((finding) => finding.severity === 'error');
  const shown = groupByRule(tab === 'warnings' ? warnings : errors);
  const picked = warnings.filter((finding) => selected.has(finding.key) && isSelectable(finding));
  const queued = errors.filter((finding) => finding.delivery === 'queued').map((finding) => finding.key);
  const canPick = tab === 'warnings' && warnings.some(isSelectable);
  const canSendErrors =
    tab === 'errors' && queued.length > 0 && (view.followUpsPaused === true || view.reviewer !== 'available');
  // The note goes with the next request, so it shows only while one is ready to send.
  const noteSent = pendingRule !== undefined || (canPick && picked.length > 0) || canSendErrors;
  const footer = noteSent || canPick || receipt !== undefined || error !== undefined;
  const findingsList = (
    <>
      <Tabs value={tab} onValueChange={(value) => onTabChange(value === 'errors' ? 'errors' : 'warnings')}>
        <TabsList>
          <TabsTrigger value="warnings">
            {t('lint.ui.warnings_1430f', 'Warnings')} {counts.held + counts.requested}
          </TabsTrigger>
          <TabsTrigger value="errors">
            {t('lint.ui.errors_805e8', 'Errors')} {counts.errors}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <p className="flex items-center gap-1.5 text-sm text-po-dim" data-testid="code-review-guidance">
        {guidance.calm ? <CheckIcon aria-hidden className="size-3 text-po-green" /> : null}
        {guidance.text}
      </p>
      {shown.length === 0 ? (
        <p className="text-base text-po-dim" data-testid="code-review-empty">
          {tab === 'warnings'
            ? t('lint.ui.noWarningsInThisSession', 'No warnings in this session.')
            : t('lint.ui.noErrorsInThisSession', 'No errors in this session.')}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {shown.map((group) => (
            <RuleSection
              key={group.ruleId}
              group={group}
              view={view}
              pickable={tab === 'warnings'}
              open={expanded.has(group.ruleId)}
              selected={selected}
              onToggle={() => onToggleRule(group.ruleId)}
              onSelectedChange={onSelectedChange}
              onEditRule={() => onPendingRuleChange?.(pendingRuleFor(group.findings))}
              busy={busy}
              review={review}
              openCode={openCode}
              onToggleCode={onToggleCode}
            />
          ))}
        </div>
      )}
    </>
  );
  const footerContent = footer ? (
    <>
      {noteSent ? (
        <Textarea
          rows={2}
          maxLength={2000}
          value={comment}
          disabled={busy}
          aria-label={t('lint.ui.noteForPo', 'Note for Po')}
          placeholder={t('lint.ui.addANoteForPoOptional', 'Add a note for Po (optional)')}
          data-testid="code-review-comment"
          onChange={(event) => onCommentChange?.(event.target.value)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-po-red">
          {error}
        </p>
      ) : null}
      {receipt ? (
        <p role="status" className="flex items-center gap-1.5 text-sm text-po-text" data-testid="code-review-receipt">
          <CheckIcon aria-hidden className="size-3 text-po-green" />
          {receipt}
        </p>
      ) : null}
      {pendingRule ? (
        <span className="flex flex-wrap items-center justify-between gap-2" data-testid="code-review-rule-confirm">
          <span className="min-w-0 text-sm text-po-text">{pendingRuleText(pendingRule, t)}</span>
          <span className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => onPendingRuleChange?.(undefined)}>
              {t('lint.ui.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="code-review-rule-send"
              loading={busy}
              disabled={busy}
              onClick={() => onAsk('rules', pendingRule.keys)}
            >
              {t('lint.ui.send', 'Send')}
            </Button>
          </span>
        </span>
      ) : canPick ? (
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-po-dim">
            {t('lint.ui.selected_bc67a', '{count} selected', { count: picked.length })}
          </span>
          <span className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy || picked.length === 0}
              onClick={() => onPendingRuleChange?.(pendingRuleFor(picked))}
            >
              {t('lint.ui.updateRulesInstead', 'Update rules instead')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="code-review-fix"
              loading={busy}
              disabled={busy || picked.length === 0}
              onClick={() =>
                onAsk(
                  'fix',
                  picked.map((finding) => finding.key),
                )
              }
            >
              {t('lint.ui.askPoToFix_87154', 'Ask Po to fix {count}', { count: picked.length })}
            </Button>
          </span>
        </span>
      ) : canSendErrors ? (
        <Button
          variant="primary"
          size="sm"
          className="self-end"
          data-testid="code-review-send-errors"
          loading={busy}
          disabled={busy}
          onClick={() => onAsk('fix', queued)}
        >
          {t('lint.ui.sendErrorsToPo', 'Send errors to Po')}
        </Button>
      ) : null}
    </>
  ) : null;
  if (inline) {
    return (
      <div className="flex flex-col gap-3" data-testid="code-review-detail">
        {findingsList}
        {footerContent ? (
          <div className="flex flex-col items-stretch gap-2 border-t border-po-border-soft pt-2">{footerContent}</div>
        ) : null}
      </div>
    );
  }
  const body = (
    <>
      <SheetHeader
        className="h-auto items-start py-3"
        closeLabel={t('lint.ui.closeReviewFindings', 'Close review findings')}
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <SheetTitle>{t('lint.ui.reviewFindings', 'Review findings')}</SheetTitle>
          <SheetDescription>
            {t('lint.ui.reviewedThisSession_9f78c', '{files} reviewed this session', {
              files: plural(view.reviewed, 'file', t),
            })}
          </SheetDescription>
        </div>
      </SheetHeader>
      <SheetBody className="gap-4">{findingsList}</SheetBody>
      {footerContent ? <SheetFooter className="flex-col items-stretch py-2">{footerContent}</SheetFooter> : null}
    </>
  );
  if (!portal) {
    // The title parts need a dialog root; a non-modal one paints in place without the portal.
    return (
      <Sheet open modal={false}>
        <div
          className="flex h-full w-[440px] flex-col overflow-hidden border-l border-po-border bg-po-rail"
          data-testid="code-review-sheet"
        >
          {body}
        </div>
      </Sheet>
    );
  }
  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose?.())}>
      <SheetContent side="right" width="md" aria-describedby={undefined} data-testid="code-review-sheet">
        {body}
      </SheetContent>
    </Sheet>
  );
}

/** Inline code findings detail rendered inside po-review's Review tab via the `review.detail` slot. */
export function CodeReviewDetail({ sessionId, fingerprints }: ReviewDetailProps) {
  const t = useT();
  const view = useStore(codeReview.store, (state) => codeReview.select(state, sessionId).view);
  const [tab, setTab] = useState<CodeReviewSheetTab>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  const [openCode, setOpenCode] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [comment, setComment] = useState('');
  const [pendingRule, setPendingRule] = useState<PendingRule>();
  const [receipt, setReceipt] = useState<string>();
  const requestId = useRef(0);
  if (view === undefined) return null;
  const filteredView: CodeReviewView =
    fingerprints.length > 0
      ? (() => {
          const wanted = new Set(fingerprints);
          return {
            ...view,
            findings: view.findings.filter(
              (finding) => finding.fingerprint !== undefined && wanted.has(finding.fingerprint),
            ),
          };
        })()
      : view;
  const shownTab = tab ?? openingTab(filteredView);
  const ask = (kind: CodeReviewRequestKind, keys: string[]) => {
    if (busy || keys.length === 0) return;
    const at = (requestId.current += 1);
    const ruleIds = kind === 'rules' ? (pendingRule?.ruleIds ?? []) : [];
    setBusy(true);
    setError(undefined);
    setReceipt(undefined);
    requestCodeReview(sessionId, kind, keys, comment).then(
      (requested) => {
        if (at !== requestId.current) return;
        setBusy(false);
        setSelected(new Set());
        setComment('');
        setPendingRule(undefined);
        setReceipt(receiptText(kind, keys.length, requested, ruleIds, t));
      },
      (failure: unknown) => {
        if (at !== requestId.current) return;
        setBusy(false);
        setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
  };
  const first = groupByRule(
    filteredView.findings.filter((finding) => finding.severity === (shownTab === 'warnings' ? 'warn' : 'error')),
  )[0];
  const open = expanded ?? new Set(first ? [first.ruleId] : []);
  return (
    <CodeReviewSheetView
      inline
      view={filteredView}
      tab={shownTab}
      onTabChange={(next) => {
        setTab(next);
        setPendingRule(undefined);
        setReceipt(undefined);
      }}
      selected={selected}
      onSelectedChange={(next) => {
        setSelected(next);
        setReceipt(undefined);
      }}
      expanded={open}
      onToggleRule={(ruleId) => {
        const next = new Set(open);
        if (next.has(ruleId)) next.delete(ruleId);
        else next.add(ruleId);
        setExpanded(next);
      }}
      onAsk={ask}
      {...(pendingRule === undefined ? {} : { pendingRule })}
      onPendingRuleChange={setPendingRule}
      {...(receipt === undefined ? {} : { receipt })}
      busy={busy}
      {...(error === undefined ? {} : { error })}
      comment={comment}
      onCommentChange={setComment}
      openCode={openCode}
      onToggleCode={(key) => {
        const next = new Set(openCode);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        setOpenCode(next);
      }}
    />
  );
}
