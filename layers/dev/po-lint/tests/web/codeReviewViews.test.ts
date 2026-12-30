import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import {
  ago,
  countFindings,
  duration,
  openingTab,
  plural,
  receiptText,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/codeReviewFormat';
import {
  changedWarningWithErrorView,
  cleanView,
  findings,
  NOW,
  pausedView,
  reviewingView,
  settledView,
  unavailableFindingsView,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/codeReview.fixture';
import {
  CodeReviewSheetView,
  type CodeReviewSheetViewProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/CodeReviewSheet';
import type { CodeReviewView } from '../../src/types/webCodeReview';

const sheet = (overrides: Partial<CodeReviewSheetViewProps> = {}) =>
  renderPlugin(CodeReviewSheetView, {
    portal: false,
    view: settledView,
    tab: 'warnings',
    onTabChange: vi.fn(),
    selected: new Set<string>(),
    onSelectedChange: vi.fn(),
    expanded: new Set(['no-console-log', 'no-any-type', 'handle-errors']),
    onToggleRule: vi.fn(),
    onAsk: vi.fn(),
    ...overrides,
  } satisfies CodeReviewSheetViewProps);

describe('review formatting helpers', () => {
  it('retains model attribution on findings when reviewer is disabled', () => {
    const view: CodeReviewView = {
      ...settledView,
      reviewer: 'disabled',
      findings: settledView.findings.map((item) => ({ ...item, reviewers: ['p/a', 'p/b'] })),
    };
    expect(sheet({ view }).includes('p/a, p/b')).toBe(true);
  });

  it('formats durations across their units', () => {
    expect(duration(-5)).toBe('0s');
    expect(duration(59_000)).toBe('59s');
    expect(duration(61_000)).toBe('1m');
    expect(duration(2 * 3_600_000)).toBe('2h');
    expect(ago(NOW, NOW)).toBe('just now');
  });
});
describe('the findings sheet states', () => {
  it('lists warnings by rule with their anchored lines, changed lines and earlier asks', () => {
    const rendered = sheet({ selected: new Set([findings[2]!.key]) });
    expect(rendered.error).toBeUndefined();
    for (const text of [
      'Warnings 9',
      'Errors 2',
      'no-console-log',
      'src/alpha/ index.ts :12',
      'value0);',
      'This line changed since the review',
      'Asked Po',
      '1 selected',
      'Ask Po to fix 1',
      'Update rules instead',
    ])
      expect(rendered.includes(text), text).toBe(true);
  });

  it('shows errors as Po’s work, without picking or a footer', () => {
    const rendered = sheet({ tab: 'errors' });
    expect(rendered.includes('Sent to Po')).toBe(true);
    expect(rendered.includes('Po fixes errors on its own')).toBe(true);
    expect(rendered.includes('Ask Po to fix')).toBe(false);
    expect(sheet({ tab: 'errors', view: reviewingView }).includes('Sent when the agent settles')).toBe(true);
  });

  it('reports a failed request and an empty session plainly', () => {
    expect(sheet({ error: 'None of these findings are current any more.' }).includes('None of these findings')).toBe(
      true,
    );
    const empty = sheet({ view: cleanView });
    expect(empty.includes('No warnings in this session.')).toBe(true);
    expect(empty.includes('selected')).toBe(false);
    expect(sheet({ view: cleanView, tab: 'errors' }).includes('No errors in this session.')).toBe(true);
    expect(sheet({ expanded: new Set() }).includes('src/alpha/ index.ts :12')).toBe(false);
  });

  it('opens a finding to its surrounding lines and links to a fuller review only when one is offered', () => {
    const key = findings[2]!.key;
    const folded = sheet({ onToggleCode: vi.fn() });
    expect(folded.includes('More code')).toBe(true);
    expect(folded.includes('read(input, 7)')).toBe(false);
    expect(folded.includes('Open in review')).toBe(false);
    const open = sheet({
      onToggleCode: vi.fn(),
      openCode: new Set([key]),
      review: { label: 'Open in review', open: vi.fn() },
    });
    expect(open.includes('Less code')).toBe(true);
    expect(open.includes('read(input, 7)')).toBe(true);
    expect(open.includes('Open in review')).toBe(true);
  });

  it('mounts through its portal without throwing', () => {
    expect(sheet({ portal: true }).error).toBeUndefined();
  });

  it('renders inline without the sheet overlay shell', () => {
    const inline = sheet({ inline: true });
    expect(inline.error).toBeUndefined();
    expect(inline.html).toContain('data-testid="code-review-detail"');
    expect(inline.html).not.toContain('data-testid="code-review-sheet"');
    expect(inline.includes('Warnings 9')).toBe(true);
  });
});

const warnings = findings.filter((item) => item.severity === 'warn');
const errorOne = findings[0]!;
const changedOne = warnings.find((item) => item.changed === true)!;

describe('opening tab and counts', () => {
  it.each([
    ['paused with pickable warnings', pausedView, 'errors'],
    ['only unpickable warnings beside an error', changedWarningWithErrorView, 'errors'],
    [
      'warnings all asked about',
      { ...cleanView, findings: warnings.map((item) => ({ ...item, delivery: 'requested' as const })) },
      'warnings',
    ],
    ['only a changed warning', { ...cleanView, findings: [changedOne] }, 'warnings'],
    ['one changed warning and one error', { ...cleanView, findings: [changedOne, errorOne] }, 'errors'],
    ['pickable warnings', settledView, 'warnings'],
  ] satisfies [string, CodeReviewView, 'warnings' | 'errors'][])('%s', (_name, view, tab) => {
    expect(openingTab(view)).toBe(tab);
  });

  it('counts only pickable warnings as for you to pick', () => {
    expect(countFindings(settledView)).toMatchObject({ held: 8, selectable: 7 });
  });
});

describe('copy that matches what happened', () => {
  it('says when follow-ups are paused on the row and the guidance', () => {
    const errors = sheet({ view: pausedView, tab: 'errors' });
    expect(errors.includes('Paused after 3 automatic follow-ups')).toBe(true);
    expect(errors.includes('Po paused automatic follow-ups after 3 in a row. Send errors when you')).toBe(true);
    expect(errors.includes('Send errors to Po')).toBe(true);
    expect(sheet({ view: pausedView, tab: 'warnings' }).includes('Po paused automatic follow-ups')).toBe(true);
  });

  it('makes no promise when no review agent is bound', () => {
    const errors = sheet({ view: unavailableFindingsView, tab: 'errors' });
    expect(errors.includes('Waiting for a review agent')).toBe(true);
    expect(errors.includes('No review agent is bound, so errors are not sent automatically.')).toBe(true);
    expect(errors.includes('Sent when the agent settles')).toBe(false);
    expect(errors.includes('Send errors to Po')).toBe(true);
  });

  it('offers Send errors to Po only when errors are not going on their own', () => {
    expect(sheet({ view: reviewingView, tab: 'errors' }).includes('Send errors to Po')).toBe(false);
    expect(sheet({ view: settledView, tab: 'errors' }).includes('Send errors to Po')).toBe(false);
  });
});
describe('the sheet footer', () => {
  it('shows the note only when it goes with a request', () => {
    expect(sheet().html.includes('code-review-comment')).toBe(false);
    expect(sheet({ selected: new Set([findings[2]!.key]) }).html.includes('code-review-comment')).toBe(true);
    expect(sheet({ tab: 'errors' }).html.includes('code-review-comment')).toBe(false);
    expect(sheet({ view: pausedView, tab: 'errors' }).html.includes('code-review-comment')).toBe(true);
  });

  it('folds every rule when none is expanded', () => {
    const folded = sheet({ expanded: new Set() });
    expect(folded.html.includes('code-review-finding')).toBe(false);
    expect(folded.includes('no-console-log')).toBe(true);
  });

  it('asks before a rules request, from a group or the selection, and keeps Cancel when the findings empty out', () => {
    const one = sheet({ pendingRule: { keys: ['a', 'b'], ruleIds: ['no-console-log'] } });
    expect(one.includes('Ask Po to change no-console-log for 2 findings?')).toBe(true);
    expect(one.includes('Cancel')).toBe(true);
    expect(one.html.includes('code-review-comment')).toBe(true);
    const several = sheet({
      pendingRule: { keys: ['a', 'b', 'c'], ruleIds: ['no-console-log', 'prefer-named-export'] },
    });
    expect(several.includes('Ask Po to update 2 rules for 3 findings?')).toBe(true);
    const gone = sheet({
      view: cleanView,
      pendingRule: { keys: ['a'], ruleIds: ['no-console-log'] },
      error: 'None of these findings are current any more.',
    });
    expect(gone.includes('Cancel')).toBe(true);
    expect(gone.includes('None of these findings are current any more.')).toBe(true);
  });

  it('words the receipt from what Po accepted', () => {
    expect(receiptText('fix', 2, 2, [])).toBe('Sent to Po: 2 findings');
    expect(receiptText('rules', 3, 2, ['no-console-log'])).toBe(
      'Po received 2 of 3. The rest changed since the review.',
    );
    expect(receiptText('rules', 2, 2, ['no-console-log'])).toBe('Asked Po to change no-console-log for 2 findings');
    expect(receiptText('rules', 3, 3, ['a', 'b'])).toBe('Asked Po to update 2 rules for 3 findings');
  });

  it('keeps the receipt after the list empties, and the note and selection after a failure', () => {
    const received = sheet({ view: cleanView, receipt: 'Sent to Po: 2 findings' });
    expect(received.includes('Sent to Po: 2 findings')).toBe(true);
    expect(received.html.includes('role="status"')).toBe(true);
    const failed = sheet({ selected: new Set([findings[2]!.key]), comment: 'keep worker logs', error: 'offline' });
    expect(failed.includes('offline')).toBe(true);
    expect(failed.includes('keep worker logs')).toBe(true);
    expect(failed.includes('1 selected')).toBe(true);
  });
});

it('translates review copy and computed counts through the caller translator', () => {
  const dispose = registerLocaleCatalog('zh-CN', {
    'lint.ui.reviewFindings': '检查结果',
    'lint.ui.files': '{count} 个文件',
    'lint.ui.s': '{count}秒',
    'lint.ui.ago': '{duration}前',
  });
  try {
    setLocale('zh-CN');
    expect(sheet().includes('检查结果')).toBe(true);
    const translate = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match));
    const injected = vi.fn(translate);
    expect(plural(2, 'file', injected)).toBe('2 files');
    expect(injected).toHaveBeenCalledWith('lint.ui.files', '{count} files', { count: 2 });
    expect(ago(NOW - 2000, NOW, injected)).toBe('2s ago');
    expect(injected).toHaveBeenCalledWith('lint.ui.s', '{count}s', { count: 2 });
  } finally {
    dispose();
    resetLocaleForTests();
  }
});
