import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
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
  fontOf,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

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
  tabGuidance,
} from '../../_lib/codeReviewFormat';
import { codeReview, codeReviewActivitySource, requestCodeReview } from '../../_lib/codeReviewStore.native';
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
  /** True when embedded inline inside another view (e.g. the Review tab) without its overlay sheet shell. */
  inline?: boolean;
  onClose?: () => void;
  /** Findings whose surrounding lines are shown; the rest show the flagged line only. */
  openCode?: ReadonlySet<string>;
  onToggleCode?: (key: string) => void;
}

/** React Native has no checkbox; a pressable box with the checkbox role reads the same to VoiceOver and TalkBack. */
function PickBox({
  checked,
  disabled = false,
  label,
  onChange,
}: {
  checked: boolean | 'mixed';
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      hitSlop={12}
      onPress={() => onChange(checked !== true)}
      style={styles.box(checked !== false, disabled)}
    >
      {checked === true ? <CheckIcon size={12} color="bg" /> : null}
      {checked === 'mixed' ? <View style={styles.dash} /> : null}
    </Pressable>
  );
}

function CodeLine({ finding, expanded }: { finding: CodeReviewFindingView; expanded: boolean }) {
  const t = useT();
  if (finding.changed) {
    return (
      <Text style={[styles.code, styles.changed]} testID="code-review-changed">
        {t('lint.ui.thisLineChangedSinceTheReview', 'This line changed since the review')}
      </Text>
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
      style={styles.code}
      path={finding.path}
      gutter={String(lines.at(-1)?.value.line ?? anchored).length}
      lines={lines}
      testID="code-review-code"
    />
  );
}

function FindingRow({
  finding,
  view,
  pickable,
  checked,
  onCheckedChange,
  expanded,
  onToggleCode,
}: {
  finding: CodeReviewFindingView;
  view: CodeReviewView;
  pickable: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  expanded: boolean;
  onToggleCode: (() => void) | undefined;
}) {
  const t = useT();
  const note = deliveryNote(finding, view, t);
  const expandable = onToggleCode !== undefined && !finding.changed && (finding.context?.length ?? 0) > 1;
  return (
    <View style={styles.finding} testID="code-review-finding">
      {pickable ? (
        <PickBox
          checked={checked}
          disabled={!isSelectable(finding)}
          label={t('lint.ui.pick', 'Pick {value1}', { value1: location(finding) })}
          onChange={onCheckedChange}
        />
      ) : null}
      <View style={styles.findingBody}>
        <View style={styles.inline}>
          <Text style={styles.location} numberOfLines={1} ellipsizeMode="middle">
            {location(finding)}
          </Text>
          {note ? (
            <View style={styles.inline}>
              {finding.delivery === 'sent' || finding.delivery === 'requested' ? (
                <CheckIcon size={12} color="green" />
              ) : null}
              <Text style={styles.dim}>{note}</Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.message}>{finding.message}</Text>
        {finding.reviewers?.length ? <Text style={styles.dim}>{finding.reviewers.join(', ')}</Text> : null}
        <CodeLine finding={finding} expanded={expanded} />
        {expandable ? (
          <Button
            variant="ghost"
            size="xs"
            style={styles.start}
            accessibilityState={{ expanded }}
            testID="code-review-context-toggle"
            onPress={onToggleCode}
          >
            {expanded ? t('lint.ui.lessCode', 'Less code') : t('lint.ui.moreCode', 'More code')}
          </Button>
        ) : null}
      </View>
    </View>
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
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <View style={styles.rule} testID="code-review-rule">
      <View style={styles.ruleHeader}>
        {pickable ? (
          <PickBox
            checked={picked === 0 ? false : picked === choosable.length ? true : 'mixed'}
            disabled={choosable.length === 0}
            label={t('lint.ui.pickEveryFinding', 'Pick every {value1} finding', { value1: group.ruleId })}
            onChange={setAll}
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          style={styles.ruleTitle}
          onPress={onToggle}
        >
          <Chevron size={14} color="dim" />
          <Text style={styles.ruleId} numberOfLines={2}>
            {group.ruleId}
          </Text>
          <Text style={styles.dim}>{plural(group.findings.length, 'finding', t)}</Text>
        </Pressable>
        <Button variant="ghost" size="xs" disabled={busy} onPress={onEditRule}>
          {t('lint.ui.editRule', 'Edit rule')}
        </Button>
      </View>
      {open ? (
        <View style={styles.findings}>
          {group.findings.map((finding) => (
            <FindingRow
              key={finding.key}
              finding={finding}
              view={view}
              pickable={pickable}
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
        </View>
      ) : null}
    </View>
  );
}

/**
 * Every finding of the session's current reviews, by rule, as a bottom sheet.
 * Errors go to Po on their own while a review agent is bound, so only warnings
 * can be picked: the person decides which are worth fixing, or that a rule
 * itself should change.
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
  inline = false,
  onClose,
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
  const hasFooter = noteSent || canPick || receipt !== undefined || error !== undefined;
  const footerContent = hasFooter ? (
    <>
      {noteSent ? (
        <Textarea
          rows={2}
          maxLength={2000}
          value={comment}
          disabled={busy}
          accessibilityLabel={t('lint.ui.noteForPo', 'Note for Po')}
          placeholder={t('lint.ui.addANoteForPoOptional', 'Add a note for Po (optional)')}
          testID="code-review-comment"
          onChangeText={(text) => onCommentChange?.(text)}
        />
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {receipt ? (
        <View style={styles.note} accessibilityLiveRegion="polite" testID="code-review-receipt">
          <CheckIcon size={12} color="green" />
          <Text style={[styles.receipt, styles.shrink]}>{receipt}</Text>
        </View>
      ) : null}
      {pendingRule ? (
        <>
          <Text style={styles.receipt} testID="code-review-rule-confirm">
            {pendingRuleText(pendingRule, t)}
          </Text>
          <View style={styles.actions}>
            <Button variant="outline" size="md" style={styles.action} onPress={() => onPendingRuleChange?.(undefined)}>
              {t('lint.ui.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              size="md"
              style={styles.action}
              testID="code-review-rule-send"
              loading={busy}
              disabled={busy}
              onPress={() => onAsk('rules', pendingRule.keys)}
            >
              {t('lint.ui.send', 'Send')}
            </Button>
          </View>
        </>
      ) : canPick ? (
        <>
          <Text style={styles.dim}>{t('lint.ui.selected_bc67a', '{count} selected', { count: picked.length })}</Text>
          <View style={styles.actions}>
            <Button
              variant="outline"
              size="md"
              style={styles.action}
              disabled={busy || picked.length === 0}
              onPress={() => onPendingRuleChange?.(pendingRuleFor(picked))}
            >
              {t('lint.ui.updateRulesInstead', 'Update rules instead')}
            </Button>
            <Button
              variant="primary"
              size="md"
              style={styles.action}
              testID="code-review-fix"
              loading={busy}
              disabled={busy || picked.length === 0}
              onPress={() =>
                onAsk(
                  'fix',
                  picked.map((finding) => finding.key),
                )
              }
            >
              {t('lint.ui.askPoToFix_87154', 'Ask Po to fix {count}', { count: picked.length })}
            </Button>
          </View>
        </>
      ) : canSendErrors ? (
        <Button
          variant="primary"
          size="md"
          testID="code-review-send-errors"
          loading={busy}
          disabled={busy}
          onPress={() => onAsk('fix', queued)}
        >
          {t('lint.ui.sendErrorsToPo', 'Send errors to Po')}
        </Button>
      ) : null}
    </>
  ) : undefined;
  const findingsList = (
    <View style={styles.body}>
      <Tabs value={tab} onValueChange={(value) => onTabChange(value === 'errors' ? 'errors' : 'warnings')}>
        <TabsList>
          <TabsTrigger value="warnings">
            {t('lint.ui.warnings_513df', 'Warnings {value1}', { value1: counts.held + counts.requested })}
          </TabsTrigger>
          <TabsTrigger value="errors">
            {t('lint.ui.errors_a48a4', 'Errors {value1}', { value1: counts.errors })}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <View style={styles.note} testID="code-review-guidance">
        {guidance.calm ? <CheckIcon size={12} color="green" /> : null}
        <Text style={[styles.dim, styles.shrink]}>{guidance.text}</Text>
      </View>
      {shown.length === 0 ? (
        <Text style={styles.message} testID="code-review-empty">
          {tab === 'warnings'
            ? t('lint.ui.noWarningsInThisSession', 'No warnings in this session.')
            : t('lint.ui.noErrorsInThisSession', 'No errors in this session.')}
        </Text>
      ) : (
        shown.map((group) => (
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
            openCode={openCode}
            onToggleCode={onToggleCode}
          />
        ))
      )}
    </View>
  );
  if (inline) {
    return (
      <View style={styles.body} testID="code-review-detail">
        {findingsList}
        {footerContent ? <View style={styles.footer}>{footerContent}</View> : null}
      </View>
    );
  }
  const footer = footerContent ? <SheetFooter style={styles.footer}>{footerContent}</SheetFooter> : undefined;
  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose?.())}>
      <SheetContent footer={footer}>
        <SheetHeader closeLabel={t('lint.ui.closeReviewFindings', 'Close review findings')}>
          <View style={styles.heading}>
            <SheetTitle>{t('lint.ui.reviewFindings', 'Review findings')}</SheetTitle>
            <SheetDescription>
              {t('lint.ui.reviewedThisSession', '{value1} reviewed this session', {
                value1: plural(view.reviewed, 'file', t),
              })}
            </SheetDescription>
          </View>
        </SheetHeader>
        <SheetBody testID="code-review-sheet">{findingsList}</SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/** Inline code findings detail rendered inside po-review's Review tab via the `review.detail` slot. */
export function CodeReviewDetail({ sessionId, fingerprints }: ReviewDetailProps) {
  const t = useT();
  const view = useSyncExternalStore(
    useCallback((listener: () => void) => codeReviewActivitySource.subscribe(listener), []),
    () => codeReview.select(codeReview.store.state, sessionId).view,
  );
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
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  heading: { flexShrink: 1, gap: theme.spacing(0.5) },
  body: { gap: theme.spacing(4) },
  inline: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.spacing(1.5) },
  note: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  shrink: { flexShrink: 1 },
  start: { alignSelf: 'flex-start' },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  message: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.text,
  },
  receipt: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  rule: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  ruleHeader: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2.5) },
  ruleTitle: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minHeight: 44 },
  ruleId: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  findings: { gap: theme.spacing(4) },
  finding: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2.5) },
  findingBody: { flex: 1, gap: theme.spacing(1.5) },
  location: {
    flexShrink: 1,
    paddingHorizontal: theme.spacing(1.5),
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.deep,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  code: {
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(1),
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.deep,
  },
  changed: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontStyle: 'italic',
    color: theme.colors.dim,
  },
  box: (filled: boolean, disabled: boolean) => ({
    width: 20,
    height: 20,
    marginTop: theme.spacing(0.5),
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: filled ? theme.colors.green : theme.colors.border,
    backgroundColor: filled ? theme.colors.green : theme.colors.deep,
    opacity: disabled ? 0.5 : 1,
  }),
  dash: { width: 10, height: 2, borderRadius: 1, backgroundColor: theme.colors.bg },
  footer: { flexDirection: 'column', flexWrap: 'nowrap', alignItems: 'stretch' },
  actions: { flexDirection: 'row', gap: theme.spacing(2) },
  action: { flex: 1 },
}));
