import type { ReviewerView, ReviewEscalation, ReviewView, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ChevronRightIcon, Kbd, ShieldIcon } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

const NOW = 1_797_900_000_000;

const reviewer = (
  reviewerId: string,
  label: string,
  escalateAfter: number | 'never',
  extra: Partial<ReviewerView> = {},
): ReviewerView => ({
  reviewerId,
  label,
  escalateAfter,
  state: 'clean',
  summary: '',
  findings: [],
  updatedAt: NOW,
  ...extra,
});

const view = (reviewers: ReviewerView[], extra: Partial<ReviewView> = {}): ReviewView => ({
  sessionId: 'session-1',
  reviewers,
  escalations: [],
  accepted: [],
  totals: { handled: 18, suggestions: 0, needsYou: 0 },
  updatedAt: NOW,
  ...extra,
});

const quiet = [
  reviewer('code', 'Code', 3, { summary: '148 files', handled: { outcome: '18 errors fixed', effort: '6 rounds' } }),
  reviewer('goal', 'Goal', 2, { summary: 'Score 9', handled: { outcome: 'Score 9 of 10, goal accepted' } }),
  reviewer('story', 'Story', 'never', { summary: '6 stories', handled: { outcome: 'No issues in 6 stories' } }),
];

const repeat: ReviewEscalation = {
  id: 'code-1',
  kind: 'repeat',
  reviewerId: 'code',
  fingerprints: ['a', 'b'],
  rounds: [1, 2, 3],
  why: 'The same problem came back after 3 rounds of fixes',
  title: '2 errors keep coming back in reviewGuard.ts',
  pausedAt: NOW - 120_000,
  findings: [
    {
      fingerprint: 'a',
      severity: 'blocking',
      delivery: 'auto',
      title: '2 errors keep coming back in reviewGuard.ts',
      ruleRef: { id: 'no-ambient-env' },
      evidence: {
        kind: 'code',
        path: 'services/reviewGuard.ts',
        line: 42,
        excerpt: 'const token = process.env.PO_TOKEN;',
      },
    },
  ],
};

const runaway: ReviewEscalation = {
  id: 'runaway-1',
  kind: 'runaway',
  fingerprints: [],
  rounds: [1, 2, 3, 4, 5, 6],
  why: 'Po kept finding new problems',
  pausedAt: NOW - 60_000,
};

const goalWaits: ReviewEscalation = {
  id: 'goal-1',
  kind: 'repeat',
  reviewerId: 'goal',
  fingerprints: ['g'],
  rounds: [1, 2],
  why: 'Goal review failed twice',
  title: 'Goal review failed twice',
  pausedAt: NOW,
  externalDecision: { kind: 'approval', id: 'approval-1' },
  findings: [
    {
      fingerprint: 'g',
      severity: 'blocking',
      delivery: 'auto',
      title: 'Goal review failed twice',
      evidence: {
        kind: 'score',
        score: 6,
        criteria: [
          { label: 'Tests pass', met: true },
          { label: 'Docs updated', met: false },
        ],
      },
    },
  ],
};

const suggestion = (fingerprint: string, title: string, rule: string, path: string, line: number, excerpt: string) => ({
  fingerprint,
  severity: 'advisory' as const,
  delivery: 'held' as const,
  title,
  ruleRef: { id: rule },
  evidence: { kind: 'code' as const, path, line, excerpt },
});

export const fixtures = {
  allClear: view(quiet),
  workingOnItsOwn: view([
    reviewer('code', 'Code', 3, { state: 'fixing', summary: 'Po is fixing 4 errors', round: 2 }),
    reviewer('goal', 'Goal', 2, { summary: 'Score 9' }),
    reviewer('story', 'Story', 'never', { state: 'checking', summary: 'Checking 2 stories' }),
  ]),
  optionalSuggestions: view(
    [
      reviewer('code', 'Code', 3, {
        summary: '148 files',
        findings: [
          suggestion(
            's1',
            'Extract the magic number `120_000` (lock acquisition timeout in milliseconds) into a named constant.',
            'prefer-named-constants',
            'services/sessionLock.ts',
            48,
            'const deadline = Date.now() + 120_000;',
          ),
          suggestion(
            's2',
            'Move the inline style to a token class so the panel follows the active theme.',
            'no-inline-style',
            'components/StatusPanel.tsx',
            17,
            "<div style={{ padding: '12px', color: '#9aa4b2' }}>",
          ),
        ],
      }),
      quiet[1]!,
      quiet[2]!,
    ],
    { totals: { handled: 18, suggestions: 2, needsYou: 0 } },
  ),
  needsYou: view(
    [reviewer('code', 'Code', 3, { state: 'needs-you', summary: '2 errors keep coming back' }), quiet[1]!, quiet[2]!],
    { escalations: [repeat], totals: { handled: 18, suggestions: 0, needsYou: 1 } },
  ),
  runaway: view(
    [
      reviewer('code', 'Code', 3, { state: 'fixing' }),
      quiet[1]!,
      reviewer('story', 'Story', 'never', { state: 'fixing' }),
    ],
    { escalations: [runaway], totals: { handled: 24, suggestions: 0, needsYou: 1 } },
  ),
  goalWaits: view(quiet, { escalations: [goalWaits] }),
  off: view(quiet.map((item) => ({ ...item, state: 'off' as const }))),
  pending: view([reviewer('code', 'Code', 3, { state: 'needs-you' }), quiet[1]!, quiet[2]!], {
    escalations: [{ ...repeat, guidance: { status: 'queued', at: NOW } }],
    totals: { handled: 18, suggestions: 0, needsYou: 1 },
  }),
  failed: view([reviewer('code', 'Code', 3, { state: 'needs-you' }), quiet[1]!, quiet[2]!], {
    escalations: [{ ...repeat, guidance: { status: 'failed', at: NOW, error: 'the session is busy' } }],
    totals: { handled: 18, suggestions: 0, needsYou: 1 },
  }),
  resumed: view(quiet, {
    resumedAt: NOW,
    accepted: [{ reviewerId: 'code', fingerprint: 's1', title: 'Prefer an Effect service here', acceptedAt: NOW }],
  }),
};

/** Minimal slot props for stories; actions resolve without a session. */
export const storyProps = {
  sessionId: 'session-1',
  openSettings: () => undefined,
} as unknown as WebPluginSlotProps;

export const resolveAct = async () => ({ ok: true, status: 200 });
export const staleAct = async () => ({ ok: false, status: 409, error: 'These findings are not current any more.' });

/** The dock's card frame (ActivityDock heading, icon, key hint and chevron) around a fill body. */
export function ReviewDockFrame({
  label,
  width = 360,
  children,
}: {
  label?: string;
  width?: number;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      {label ? <span className="text-2xs tracking-widest text-po-dim uppercase">{label}</span> : null}
      <div className="flex flex-col gap-3 bg-po-rail px-4 py-4" style={{ width }}>
        <div className="flex shrink-0 gap-3 rounded-lg border border-po-border-soft px-4 py-4">
          <ShieldIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-po-hi" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi">Review</span>
              <Kbd className="bg-po-bg">c r</Kbd>
              <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-faint" />
            </span>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
