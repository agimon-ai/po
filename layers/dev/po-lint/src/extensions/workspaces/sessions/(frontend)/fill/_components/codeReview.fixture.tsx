import type { CodeReviewFindingView, CodeReviewView } from '../../../../../../types/webCodeReview';

/** A fixed clock, so every render of a story prints the same durations. */
export const NOW = 1_760_000_000_000;
const SECOND_MS = 1_000;

const finding = (
  overrides: Partial<CodeReviewFindingView> & Pick<CodeReviewFindingView, 'ruleId' | 'path' | 'message'>,
): CodeReviewFindingView => ({
  key: `${overrides.ruleId}:${overrides.path}:${overrides.line ?? ''}`,
  severity: 'warn',
  delivery: 'held',
  ...overrides,
});

/** The anchored line between plausible neighbours, as the publisher sends five each side. */
const around = (line: number, code: string): NonNullable<CodeReviewFindingView['context']> =>
  Array.from({ length: 11 }, (_, index) => line - 5 + index)
    .filter((at) => at > 0)
    .map((at) => ({
      line: at,
      text: at === line ? code : at < line ? `const step${at} = read(input, ${at});` : `write(step${line - 1});`,
    }));
export const findings: CodeReviewFindingView[] = [
  finding({
    ruleId: 'no-any-type',
    severity: 'error',
    delivery: 'sent',
    path: 'src/alpha/index.ts',
    line: 1,
    anchor: '1#kdq',
    code: 'export const alpha: any = 3;',
    context: around(1, 'export const alpha: any = 3;'),
    message: 'Explicit any on alpha. Use number or let TypeScript infer it.',
  }),
  finding({
    ruleId: 'handle-errors',
    severity: 'error',
    delivery: 'queued',
    path: 'src/beta/index.ts',
    line: 14,
    anchor: '14#pwe',
    code: '} catch {}',
    message: 'The failure is discarded. Report it or return a documented fallback.',
  }),
  ...[
    'src/alpha/index.ts:12',
    'src/alpha/utils.ts:8',
    'src/alpha/worker.ts:21',
    'src/beta/log.ts:3',
    'src/beta/index.ts:40',
  ].map((where, index) => {
    const [path, line] = where.split(':') as [string, string];
    return finding({
      ruleId: 'no-console-log',
      path,
      line: Number(line),
      anchor: `${line}#abc`,
      message: 'console.log left in production code.',
      ...(index === 2
        ? { changed: true }
        : {
            code: `console.log('debug', value${index});`,
            context: around(Number(line), `console.log('debug', value${index});`),
          }),
      ...(index === 4 ? { delivery: 'requested' as const } : {}),
    });
  }),
  ...['src/alpha/index.ts', 'src/alpha/utils.ts', 'src/beta/index.ts', 'src/beta/log.ts'].map((path) =>
    finding({
      ruleId: 'prefer-named-export',
      path,
      message: 'Default export; name it so imports stay greppable.',
    }),
  ),
];

export const reviewingView: CodeReviewView = {
  reviewer: 'available',
  reviewing: [{ boundary: 'alpha', files: 2, startedAt: NOW - 12 * SECOND_MS }],
  waiting: [{ boundary: 'beta', files: 1 }],
  reviewed: 5,
  failed: 0,
  lastReviewAt: NOW - 4 * SECOND_MS,
  findings,
};

/** A busy session: files outside any boundary each wait as their own row, as the live dock showed. */
export const busyView: CodeReviewView = {
  ...reviewingView,
  reviewing: [
    ...reviewingView.reviewing,
    { boundary: 'gamma', files: 3, startedAt: NOW - 40 * SECOND_MS },
    { boundary: 'delta', files: 1, startedAt: NOW - 3 * SECOND_MS },
    { boundary: 'epsilon', files: 4, startedAt: NOW - SECOND_MS },
  ],
  waiting: Array.from({ length: 12 }, (_, index) => ({
    boundary: `packages/core/po-core/src/services/session${index}/index.ts`,
    files: 1,
  })),
};

export const settledView: CodeReviewView = {
  ...reviewingView,
  reviewing: [],
  waiting: [],
  reviewed: 7,
  lastReviewAt: NOW - 95 * SECOND_MS,
  findings: findings.map((item) => (item.delivery === 'queued' ? { ...item, delivery: 'sent' as const } : item)),
};

export const cleanView: CodeReviewView = { ...settledView, findings: [] };

export const firstView: CodeReviewView = {
  reviewer: 'available',
  reviewing: [],
  waiting: [],
  reviewed: 0,
  failed: 0,
  findings: [],
};

export const unavailableView: CodeReviewView = { ...firstView, reviewer: 'unavailable' };

export const failedView: CodeReviewView = { ...settledView, failed: 2 };

/** The first review of the session failed: no empty state, nothing to celebrate. */
export const firstFailedView: CodeReviewView = { ...firstView, failed: 1 };

const queuedErrors = findings
  .filter((item) => item.severity === 'error')
  .map((item) => ({ ...item, delivery: 'queued' as const }));

/** No review agent: a file waits, one failed, and an error sits queued with nowhere to go. */
export const unavailableFindingsView: CodeReviewView = {
  ...settledView,
  reviewer: 'unavailable',
  waiting: [{ boundary: 'beta', files: 1 }],
  failed: 1,
  findings: [...queuedErrors, ...findings.filter((item) => item.severity === 'warn')],
};

/** Three automatic follow-ups went out; the next errors wait for the person. */
export const pausedView: CodeReviewView = {
  ...settledView,
  followUpsPaused: true,
  findings: [...queuedErrors, ...findings.filter((item) => item.severity === 'warn')],
};

/** The one warning changed since the review, so there is nothing to pick and the sheet opens on Errors. */
export const changedWarningWithErrorView: CodeReviewView = {
  ...settledView,
  findings: [findings[0]!, ...findings.filter((item) => item.changed === true)],
};

export const errorsOnlyView: CodeReviewView = {
  ...settledView,
  findings: settledView.findings.filter((item) => item.severity === 'error'),
};

export const longPathsView: CodeReviewView = {
  ...settledView,
  findings: [
    finding({
      ruleId: 'no-console-log',
      path: 'packages/core/po-core/src/services/sessionOrchestration/handlers/backgroundReconciliation/index.ts',
      line: 1284,
      code: "console.log('reconcile', state);",
      message: 'console.log left in production code.',
    }),
    finding({
      ruleId: 'no-console-log',
      path: 'src/a/averyveryveryverylongfilenamethatkeepsgoingwithoutanyslashes.component.native.tsx',
      line: 7,
      code: "console.log('mount');",
      message: 'console.log left in production code.',
    }),
  ],
};
