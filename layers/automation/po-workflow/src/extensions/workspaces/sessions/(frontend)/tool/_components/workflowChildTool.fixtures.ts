/** Realistic child-tool payloads, shared by the web and native stories so the two cards show the same states. */

export const childJson = (payload: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }],
  details: payload,
});

export const SPAWN_ARGS = {
  job: 'review-api',
  prompt: 'Review the API diff against the contract tests.',
  inputs: { branch: 'feat/hub-auth', strict: true },
};

export const RUNNING_CHILD = {
  invocationId: 'inv-7c41e2',
  job: 'review-api',
  state: 'running',
  sessionIds: ['s-child-1'],
  startedAt: '2025-01-14T09:20:04.000Z',
};

export const FAILED_CHILD = {
  invocationId: 'inv-52aa09',
  job: 'migrate-db',
  state: 'failed',
  sessionIds: ['s-child-2', 's-child-3'],
  startedAt: '2025-01-14T09:01:00.000Z',
  endedAt: '2025-01-14T09:07:42.000Z',
  error: 'The child stopped after 3 attempts: migration 0042 conflicts with main.',
};

export const CHILDREN = {
  lead: 's-lead',
  continuations: 1,
  maxContinuations: 3,
  criteria: [
    { key: 'tests-pass', description: 'Unit tests pass', verifiedBy: 'review-api', status: 'checked' },
    { key: 'no-breaking-change', description: 'No contract break', verifiedBy: 'review-api', status: 'not-met' },
    { key: 'docs-updated', description: 'Docs updated', verifiedBy: 'write-docs', status: 'unchecked' },
  ],
  invocations: [
    { ...RUNNING_CHILD, state: 'completed', endedAt: '2025-01-14T09:31:10.000Z' },
    {
      invocationId: 'inv-90bd13',
      job: 'write-docs',
      state: 'running',
      sessionIds: [],
      startedAt: '2025-01-14T09:32:00.000Z',
    },
  ],
};

export const REPORT_ARGS = {
  results: {
    'tests-pass': { status: 'checked' },
    'no-breaking-change': { status: 'not-met', feedback: 'The auth header moved.' },
  },
};

export const ARTIFACTS = {
  revision: 'r-3f9e1b',
  artifacts: {
    'review.md': '# Review\n\nTwo findings.\n\n1. Header moved.\n2. Missing test.',
    'diff-summary.txt': 'src/hub/auth.ts +42 -8',
  },
};
