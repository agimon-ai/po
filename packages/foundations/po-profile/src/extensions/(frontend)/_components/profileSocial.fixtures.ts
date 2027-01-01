import type { SocialProfileItem } from './profileSocialTypes';

export {
  advancedSummary,
  CHECK_IN_OPTIONS,
  type CheckInIntervalId,
  deriveProfileHandle,
  socialHandle,
  type SocialMemoryItem,
  type SocialProfileItem,
} from './profileSocialTypes';

export const socialRhea: SocialProfileItem = {
  name: 'rhea',
  displayName: 'Rhea',
  role: 'Systems architect',
  bio: 'Systems architect. Keeps work small and verified.',
  source: 'Personal',
  avatarTint: 'green',
  activeState: 'running',
  activeSummary: 'Active in chat · 2h ago',
  activeSessionId: 'sess-rhea-01',
  persona: [
    {
      file: 'SOUL.md',
      text: 'Keep the work small and verified. Explain trade-offs before changing direction.',
    },
  ],
  playbook: 'Review open tasks each check-in. Archive completed items to memory.',
  preset: 'copilot',
  domains: ['development', 'architecture'],
  checkInEnabled: true,
  checkInInterval: '6h',
  checkIn: 'Every 6 hours',
  checkInPrompt: 'Check in on open work',
  nextCheckIn: 'Today 5:00 PM',
  voice: 'Karen',
  voiceRate: 175,
  timezone: 'Australia/Sydney',
  envKeys: ['BRAND'],
  memories: [
    {
      id: 'mem-1',
      text: 'Prefers concise PR summaries with verified commands at the top.',
      origin: 'user',
      age: '2d ago',
    },
    {
      id: 'mem-2',
      text: 'Release checklist archived after v2.4 shipped cleanly.',
      origin: 'learned',
      age: 'Today',
    },
    {
      id: 'mem-3',
      text: 'Keep test isolation under .po/test on ports 7633 and 7634.',
      origin: 'user',
      age: '5d ago',
    },
  ],
};

export const socialWriter: SocialProfileItem = {
  name: 'writer',
  displayName: 'Writer',
  role: 'Release notes and docs',
  bio: 'Turns merged PRs into clear changelogs and user docs.',
  source: 'This repository',
  avatarTint: 'blue',
  readOnlyReason: 'Defined in this repository. Edit its profile files to make changes.',
  persona: [
    {
      file: 'SOUL.md',
      text: 'Write plain, scannable release notes grounded in verified diffs.',
    },
  ],
  playbook: 'Collect merged commits on Fridays and draft a crisp changelog summary.',
  preset: 'copilot',
  domains: ['docs'],
  checkInEnabled: false,
  timezone: 'Australia/Sydney',
  memories: [
    {
      id: 'mem-w1',
      text: 'Never use em-dashes in changelogs or UI copy.',
      origin: 'user',
      age: '4d ago',
    },
  ],
};

export const socialInbox: SocialProfileItem = {
  name: 'inbox-helper',
  displayName: 'Inbox',
  role: 'Mail triage helper',
  bio: 'Summarizes incoming emails and drafts calm replies.',
  contact: 'inbox@example.com',
  source: 'Unsendbox',
  avatarTint: 'violet',
  readOnlyReason: 'Managed by Unsendbox.',
  activeState: 'done',
  activeSummary: 'Last active · Yesterday',
  persona: [
    {
      file: 'SOUL.md',
      text: 'Group urgent threads first and keep suggested replies short and polite.',
    },
  ],
  checkInEnabled: true,
  checkInInterval: '2h',
  checkIn: 'Every 2 hours',
  checkInPrompt: 'Summarize unread threads',
  nextCheckIn: 'Today 1:30 PM',
  timezone: 'Australia/Sydney',
  memories: [],
};

export const socialProfiles: readonly SocialProfileItem[] = [socialRhea, socialWriter, socialInbox];

export const socialLongAbout: SocialProfileItem = {
  name: 'researcher',
  displayName: 'Researcher',
  role: 'Long-form synthesis',
  bio: '',
  source: 'Personal',
  avatarTint: 'teal',
  activeSummary: 'In 2 open chats',
  persona: [
    {
      file: 'SOUL.md',
      text: [
        'Start by reading the primary source before summarizing or proposing changes. Cite file paths and line numbers for every factual claim.',
        'When evidence conflicts, list both sides and explain which constraint breaks the tie. Keep recommendations concrete and reversible.',
        'Prefer small, well-tested diffs over broad refactors unless the user explicitly asks for an architectural rewrite.',
      ].join('\n\n'),
    },
  ],
  checkInEnabled: false,
  memories: [],
};

export const socialTruncatedPersona: SocialProfileItem = {
  ...socialRhea,
  name: 'rhea-long',
  displayName: 'Rhea (Long persona)',
  persona: [
    {
      file: 'SOUL.md',
      text: `${socialRhea.persona?.[0]?.text ?? ''}\n\nPreview shortened.`,
    },
  ],
  lockedFields: {
    style: { reason: 'shortened', file: 'SOUL.md' },
  },
};

export const socialPartialPermissions: SocialProfileItem = {
  ...socialRhea,
  name: 'rhea-partial',
  displayName: 'Rhea (Partial)',
  lockedFields: {
    style: { reason: 'locked' },
  },
};

export const socialCheckInsLocked: SocialProfileItem = {
  ...socialRhea,
  name: 'rhea-identity-only',
  displayName: 'Rhea (Identity only)',
  readOnlyReason: "This part of the profile can't be edited here.",
  lockedFields: {
    domains: { reason: 'locked' },
  },
};

export const socialManyProfiles: readonly SocialProfileItem[] = [
  socialRhea,
  socialWriter,
  socialInbox,
  socialLongAbout,
  { ...socialRhea, name: 'ops', displayName: 'Ops', role: 'Deployments & alerts', avatarTint: 'blue' },
  { ...socialRhea, name: 'qa', displayName: 'QA', role: 'Regression checks', avatarTint: 'violet' },
  { ...socialRhea, name: 'design', displayName: 'Design', role: 'Visual systems', avatarTint: 'teal' },
  { ...socialRhea, name: 'data', displayName: 'Data', role: 'Queries & metrics', avatarTint: 'green' },
  { ...socialRhea, name: 'support', displayName: 'Support', role: 'Customer triage', avatarTint: 'blue' },
  { ...socialRhea, name: 'security', displayName: 'Security', role: 'Audit & review', avatarTint: 'violet' },
];

export const routineProfile: SocialProfileItem = {
  ...socialRhea,
  objectives: [
    {
      id: 'inbox-sweeps',
      measure: 'Inbox sweeps',
      unit: 'sweeps',
      target: 2,
      doneCondition: 'Every new request is classified',
      requiredEvidence: 'Report link for each sweep',
      window: { period: 'daily', timeZone: 'Australia/Sydney' },
    },
    {
      id: 'overdue-requests',
      measure: 'Overdue requests closed',
      unit: 'requests',
      target: 10,
      doneCondition: 'Requester has confirmed the fix',
      requiredEvidence: 'Link to the closed request',
      deadline: '2027-01-31T17:00:00+11:00',
    },
  ],
  routines: [
    {
      id: 'review-queue',
      objective: 'Keep pull requests moving toward release.',
      checks: ['Link each review to its pull request.', 'Confirm each blocker has an owner.'],
      kpis: [
        { id: 'reviews', action: 'Review pull requests', target: 5, window: 'daily', timezone: 'Australia/Sydney' },
        { id: 'blockers', action: 'Resolve blockers', target: 2, window: 'daily', timezone: 'Australia/Sydney' },
      ],
    },
  ],
};
