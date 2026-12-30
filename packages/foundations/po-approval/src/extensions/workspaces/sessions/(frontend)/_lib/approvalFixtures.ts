import type { ApprovalCardWire, ApprovalPinnedArtifactRef } from '../../../../../types/approvalActivity';
import type { ApprovalVoiceHintSource } from '../../../../../types/voiceHint';
import type { HomeApproval } from './approvalActivityModel';

/** Deterministic design fixtures only. Runtime approval code never imports this module. */
export const humanCard: ApprovalCardWire = {
  id: 'approval-schedule',
  toolCallId: 'call-1',
  operation: { kind: 'tool', name: 'calendar_schedule' },
  requirement: 'human',
  title: 'Schedule a weekly check-in?',
  summary: 'Po will start a session every Monday to prepare your weekly check-in.',
  details: [
    { label: 'When', value: 'Mondays at 9:00 AM' },
    { label: 'Time zone', value: 'Asia/Ho_Chi_Minh' },
  ],
  revision: 1,
  state: 'pending',
};

export const calendarApprovalFixture = {
  title: 'Weekly planning brief',
  compactSchedule: 'Mondays at 9:00 am · Sydney',
  summary: 'Po will create a recurring Calendar event.',
  details: [
    { label: 'Schedule', value: 'Every Monday at 9:00 am (Australia/Sydney)' },
    { label: 'Runs in', value: 'This session' },
  ],
  content: 'Summarise last week’s open tasks and draft three priorities for this week.',
  exampleFeedback: 'Move it to 10:00 am.',
  feedbackHelp: 'Your feedback goes to the session that requested this.',
} as const;

/** The Calendar request as the approval wire describes it: bounded text only, never the call's input. */
export const calendarApprovalCard: ApprovalCardWire = {
  id: 'approval-calendar',
  toolCallId: 'call-calendar',
  operation: { kind: 'codemode', name: 'calendar.create' },
  requirement: 'human',
  title: calendarApprovalFixture.title,
  summary: calendarApprovalFixture.summary,
  details: [
    { label: 'Schedule', value: calendarApprovalFixture.details[0].value },
    { label: 'Runs in', value: calendarApprovalFixture.details[1].value },
    { label: 'At a glance', value: calendarApprovalFixture.compactSchedule },
  ],
  content: calendarApprovalFixture.content,
  revision: 1,
  state: 'pending',
};

export type CalendarApprovalStoryState = 'card' | 'review' | 'reject' | 'error';
export const askCard: ApprovalCardWire = {
  id: 'approval-send',
  toolCallId: 'call-2',
  operation: { kind: 'codemode', name: 'outbox.send' },
  requirement: 'ask',
  title: 'Send the project update?',
  summary: 'Po will send the update you reviewed to Ann.',
  details: [
    { label: 'To', value: 'Ann' },
    { label: 'Subject', value: 'Project update' },
  ],
  revision: 1,
  state: 'pending',
};

export const approvedCard: ApprovalCardWire = {
  ...humanCard,
  id: 'approval-repair',
  operation: { kind: 'codemode', name: 'workflow.repairRun' },
  source: 'Workflow',
  title: 'Repair the release workflow run?',
  summary: 'Po will retry the failed build step with the fix you reviewed.',
  details: [{ label: 'Run', value: 'release · build' }],
  revision: 2,
  state: 'approved',
  reason: 'The session is paused. It runs once the session opens again.',
};

export const goneCard: ApprovalCardWire = {
  ...humanCard,
  id: 'approval-gone',
  sessionGone: true,
};

export const longCard: ApprovalCardWire = {
  ...humanCard,
  id: 'approval-long',
  title: 'Schedule the weekly planning and project follow-up for the product launch?',
  summary:
    'Po will gather updates from the launch workspace, review the open questions with the team, and prepare a single check-in for you to read whenever you are ready.',
  details: [...(humanCard.details ?? []), { label: 'Workspace', value: 'Product launch and customer follow-up' }],
};

export const runningCard: ApprovalCardWire = { ...askCard, revision: 3, state: 'running' };
export const interruptedCard: ApprovalCardWire = {
  ...askCard,
  revision: 4,
  state: 'interrupted',
  reason: 'Po stopped while this was running. It may have partly run, and it was not retried.',
};

/** A comment a browser form rule flagged: the exact text, line breaks kept, under a title that names no content. */
export const browserTextCard: ApprovalCardWire = {
  id: 'approval-browser-text',
  toolCallId: 'call-5',
  operation: { kind: 'codemode', name: 'browser.approveFormText' },
  requirement: 'human',
  source: 'Browser',
  title: 'Review browser text',
  summary:
    'Approve lets Po type this exact text once into "Add a comment" on https://www.linkedin.com/feed/. Approving does not type or publish it.',
  details: [
    {
      label: 'comment-claims',
      value: 'It says the release cut onboarding time in half, which the post does not show.',
    },
  ],
  content:
    'Congrats on the launch, Mai!\n\nWe saw onboarding time drop by half after switching to a guided setup, so this looks like the right call.\n\nHappy to share what worked for us.',
  revision: 1,
  state: 'pending',
};

export const browserTextUnavailableCard: ApprovalCardWire = {
  ...browserTextCard,
  id: 'approval-browser-text-unavailable',
  summary: `The AI reviewer was unavailable, so please review this text yourself. ${browserTextCard.summary}`,
  details: [
    {
      label: 'comment-claims',
      value: 'The AI reviewer could not run (the request timed out), so a person must review this text.',
    },
  ],
};

/** A long post: the whole text scrolls inside the card rather than being cut short. */
export const browserLongTextCard: ApprovalCardWire = {
  ...browserTextCard,
  id: 'approval-browser-long-text',
  content: Array.from(
    { length: 9 },
    (_, index) =>
      `Paragraph ${index + 1}. Po drafted this reply for the thread and kept every line break, so what you read here is exactly what gets typed.`,
  ).join('\n\n'),
};
/** The repair from the approved concept: material record changes as rows, the exact fix.md, a file to check. */
export const workflowRepairCard: ApprovalCardWire = {
  id: 'approval-workflow-repair',
  toolCallId: 'call-repair',
  operation: { kind: 'codemode', name: 'workflow.repairRun' },
  requirement: 'human',
  source: 'Workflow',
  title: 'Repair the release workflow run?',
  summary: 'Po will retry the failed build step with the fix below.',
  details: [
    { label: 'Run', value: 'release-142' },
    { label: 'Workspace', value: 'po-studio' },
    { label: 'Job', value: 'build' },
    { label: 'status', value: 'failed → pending' },
    { label: 'attempt', value: '2 → 3' },
  ],
  content: [
    '# Fix build',
    '',
    'Retry the failed build step.',
    '- Use the updated dependencies.',
    '- Bump the attempt to 3.',
    '',
    '## Why',
    '',
    'The last run failed while installing packages.',
    'The lockfile now pins the registry mirror.',
    '',
    '## Then',
    '',
    'Run the build again.',
    'If it still fails, collect the logs.',
    'Open an issue with the failing step.',
    '',
    'Continue the release session.',
  ].join('\n'),
  artifacts: [{ path: 'build.log', label: 'build.log' }],
  revision: 1,
  state: 'pending',
};

export const mcpDeleteCard: ApprovalCardWire = {
  id: 'approval-mcp-delete',
  toolCallId: 'call-mcp',
  operation: { kind: 'tool', name: 'tracker__delete_issue' },
  requirement: 'human',
  source: 'MCP',
  title: 'Delete issue ISSUE-4827 in tracker?',
  summary: 'Runs delete_issue on the tracker MCP server.',
  details: [
    { label: 'Server', value: 'tracker' },
    { label: 'Tool', value: 'delete_issue' },
  ],
  content: JSON.stringify({ issue_id: 'ISSUE-4827' }, null, 2),
  revision: 1,
  state: 'pending',
};

/** Home's cross-session list: each card keeps the session that answers it. */
export const homeApprovalFixtures: readonly HomeApproval[] = [
  {
    sessionId: 'session-home',
    card: { ...humanCard, sessionName: 'Approval on Home', workspaceName: 'po-studio' },
  },
  {
    sessionId: 'session-weekly',
    card: { ...askCard, sessionName: 'Weekly report', workspaceName: 'agiflow' },
  },
];

const SESSIONS = ['Weekly report', 'Release v1.3', 'Inbox triage'] as const;

/** A pile of distinct waiting requests, every fourth one already approved, for the many-approvals layouts. */
export const pileFixtures: readonly HomeApproval[] = Array.from({ length: 27 }, (_, index) => {
  const base = index % 2 === 0 ? askCard : humanCard;
  const n = index + 1;
  return {
    sessionId: `session-${index % SESSIONS.length}`,
    card: {
      ...base,
      id: `approval-pile-${n}`,
      toolCallId: `call-pile-${n}`,
      title: index % 2 === 0 ? `Send update ${n} to the team?` : `Schedule follow-up ${n}?`,
      ...(index % 4 === 3 ? { state: 'approved' as const, revision: 2 } : {}),
      sessionName: SESSIONS[index % SESSIONS.length],
      workspaceName: 'po-studio',
    },
  };
});

/** An offline stand-in for the requesting page, not a capture of any live site. */
export const approvalScreenshotFixture = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400">
  <rect width="640" height="400" fill="ivory"/>
  <rect width="640" height="52" fill="darkslategray"/>
  <text x="28" y="33" fill="white" font-family="sans-serif" font-size="18">Neighborhood board</text>
  <text x="48" y="107" fill="darkslategray" font-family="sans-serif" font-size="24">Write a public post</text>
  <rect x="48" y="130" width="544" height="174" rx="8" fill="white" stroke="darkslategray"/>
  <text x="68" y="165" fill="darkslategray" font-family="sans-serif" font-size="16">Share an update with your neighbors...</text>
  <rect x="48" y="326" width="96" height="40" rx="6" fill="darkslategray"/>
  <text x="74" y="352" fill="white" font-family="sans-serif" font-size="16">Publish</text>
</svg>`)}`;

/** Extension layer enable request with verified local-package lint evidence. */
export const extensionApprovalCard: ApprovalCardWire = {
  id: 'approval-extension',
  toolCallId: 'call-extension',
  operation: { kind: 'codemode', name: 'extensions.enable' },
  source: 'Extensions',
  requirement: 'human',
  title: 'Turn on a workspace layer for this session',
  summary:
    "Load the packages of layer custom-notes in this session only, from this workspace's presets.yaml. Other sessions and presets.yaml do not change.",
  details: [
    { label: 'Layer', value: 'custom-notes' },
    { label: 'Packages', value: 'po-custom-notes' },
    { label: 'Builds', value: 'po-custom-notes 3f2a9c1e0b7d' },
    {
      label: 'Lint',
      value: 'po-custom-notes: clean, 14 files, rules abcdef123456, build 3f2a9c1e0b7d, 2026-12-04T10:42:00.000Z',
    },
  ],
  revision: 1,
  state: 'pending',
};

/** The approved journey: Workflow, MCP, Calendar, Browser, then the rest of the pile; 27 in all. */
export const journeyFixtures: readonly HomeApproval[] = [
  {
    sessionId: 'session-pile-a',
    card: { ...askCard, id: 'journey-send', sessionName: 'Weekly report', workspaceName: 'po-studio' },
  },
  {
    sessionId: 'session-pile-b',
    card: { ...browserTextCard, id: 'journey-browser-0', sessionName: 'Inbox triage', workspaceName: 'po-studio' },
  },
  {
    sessionId: 'session-release',
    card: { ...workflowRepairCard, sessionName: 'Release v1.3', workspaceName: 'po-studio' },
  },
  { sessionId: 'session-inbox', card: { ...mcpDeleteCard, sessionName: 'Inbox triage', workspaceName: 'po-studio' } },
  {
    sessionId: 'session-weekly',
    card: { ...calendarApprovalCard, sessionName: 'Weekly report', workspaceName: 'po-studio' },
  },
  {
    sessionId: 'session-inbox',
    card: { ...browserTextCard, sessionName: 'Inbox triage', workspaceName: 'po-studio' },
  },
  ...pileFixtures.filter(({ card }) => card.state === 'pending').slice(0, 21),
];

// Profile settings are reviewed separately. Match the profile editor's complete before/after text.
const inboxObjectives = [
  {
    id: 'inbox',
    measure: 'Inbox reviews',
    unit: 'sweeps',
    target: 2,
    doneCondition: 'Classify all new requests',
    requiredEvidence: 'Report link per sweep',
    window: { period: 'daily', timeZone: 'Australia/Sydney' },
  },
];
export const objectiveProposal: ApprovalCardWire = {
  ...humanCard,
  id: 'inbox-review-17',
  toolCallId: 'profile-edit-17',
  revision: 2,
  operation: { kind: 'tool', name: 'profileAdmin.edit' },
  source: 'Profiles',
  title: 'Edit profile: Inbox',
  summary:
    'Replace the success criteria for assistants using this profile when they next apply it. Previous reports stay on their original definitions. This does not authorize work.',
  details: [
    { label: 'Profile', value: 'inbox' },
    { label: 'Settings revision', value: '53810dfd6ee82c906718dba648242efb57679be31cb8e9ed1b85a6dce43f3673' },
  ],
  content: ['Objectives before', 'null', 'Objectives after', JSON.stringify(inboxObjectives, null, 2)].join('\n\n'),
};

export const interruptedObjective: ApprovalCardWire = {
  ...objectiveProposal,
  state: 'interrupted',
  reason: 'Check the saved profile revision before proposing another change.',
};

const REPORT_ID = 'approval-release-report';
const REPORT_FOLDER = 'approvals/2026-05-04-ship-release-notes-a1b2c3d4';
const pin = (
  pinIndex: number,
  path: string,
  sizeBytes: number,
  extra: Pick<ApprovalPinnedArtifactRef, 'role' | 'origin'>,
): ApprovalPinnedArtifactRef => ({
  approvalId: REPORT_ID,
  revision: 2,
  pinIndex,
  sha256: `${(pinIndex + 1).toString(16).repeat(8)}${'0f'.repeat(24)}`,
  sizeBytes,
  label: path.slice(path.lastIndexOf('/') + 1),
  path,
  ...extra,
});

/** The self-contained report the assistant attached: inline CSS, no scripts, no network. */
export const reportHtmlFixture = [
  '<!doctype html><html><body style="font-family:sans-serif;margin:24px;line-height:1.5">',
  '<h1 style="font-size:22px;margin:0 0 8px">Release v1.3 readiness</h1>',
  '<p style="margin:0 0 16px">All 412 checks passed. Two follow-ups stay open and do not block the release.</p>',
  '<h2 style="font-size:16px;margin:16px 0 8px">What changes</h2>',
  '<ul><li>Faster session startup on phones</li><li>Approval reports open in a full tab</li><li>Calmer offline notices</li></ul>',
  '<h2 style="font-size:16px;margin:16px 0 8px">Checks</h2>',
  '<table style="border-collapse:collapse"><tr><td style="padding:4px 12px 4px 0">Unit</td><td>318 passed</td></tr>',
  '<tr><td style="padding:4px 12px 4px 0">Integration</td><td>86 passed</td></tr>',
  '<tr><td style="padding:4px 12px 4px 0">Visual</td><td>8 passed</td></tr></table>',
  '</body></html>',
].join('');

/** A pending request with an HTML report, its folder, and nine pins: the report plus eight evidence files. */
export const reportCard: ApprovalCardWire = {
  id: REPORT_ID,
  toolCallId: 'call-release-report',
  operation: { kind: 'codemode', name: 'release.publish' },
  requirement: 'human',
  source: 'Release',
  title: 'Publish release v1.3?',
  summary: 'Po will tag v1.3 and publish the release notes once you approve.',
  details: [
    { label: 'Version', value: 'v1.3.0' },
    { label: 'target_branch', value: 'main' },
    { label: 'Agent evidence: checksRun', value: '412 passed, 0 failed' },
    { label: 'Agent evidence: follow_ups', value: '2 open, not blocking' },
  ],
  content: Array.from(
    { length: 8 },
    (_, index) => `- Change ${index + 1}: release note line kept exactly as it will be published.`,
  ).join('\n'),
  report: { path: 'reports/release-v1.3.html', label: 'Release readiness report' },
  artifactFolder: REPORT_FOLDER,
  artifacts: [
    { path: 'evidence/checks.log', label: 'checks.log' },
    { path: 'evidence/startup.png', label: 'startup.png' },
    { path: 'evidence/approval-tab.png', label: 'approval-tab.png' },
    { path: 'evidence/offline.png', label: 'offline.png' },
    { path: 'evidence/changelog.md', label: 'changelog.md' },
    { path: 'evidence/coverage.txt', label: 'coverage.txt' },
    { path: 'evidence/bundle-size.txt', label: 'bundle-size.txt' },
    { path: 'evidence/follow-ups.md', label: 'follow-ups.md' },
  ],
  pinnedArtifacts: [
    pin(0, 'reports/release-v1.3.html', 43_008, { role: 'report', origin: 'request' }),
    pin(1, 'evidence/checks.log', 18_432, { role: 'evidence', origin: 'request' }),
    pin(2, 'evidence/startup.png', 245_760, { role: 'evidence', origin: 'assistant' }),
    pin(3, 'evidence/approval-tab.png', 198_656, { role: 'evidence', origin: 'assistant' }),
    pin(4, 'evidence/offline.png', 151_552, { role: 'evidence', origin: 'assistant' }),
    pin(5, 'evidence/changelog.md', 4_096, { role: 'evidence', origin: 'request' }),
    pin(6, 'evidence/coverage.txt', 2_048, { role: 'evidence', origin: 'assistant' }),
    pin(7, 'evidence/bundle-size.txt', 900, { role: 'evidence', origin: 'assistant' }),
    pin(8, 'evidence/follow-ups.md', 1_536, { role: 'evidence', origin: 'assistant' }),
  ],
  pinnedEvidenceCount: 9,
  revision: 2,
  state: 'pending',
  sessionId: 'session-release',
  sessionName: 'Release v1.3',
  workspaceName: 'po-studio',
  workspaceId: 'workspace-po-studio',
};

/** The same request after approval: the folder copy stays, decisions are done. */
export const reportCardDecided: ApprovalCardWire = { ...reportCard, revision: 3, state: 'approved' };

/** An owner decision: no folder is ever made for escalations, so no Open folder. */
export const escalationCard: ApprovalCardWire = {
  id: 'approval-escalation-key',
  toolCallId: 'call-escalation-key',
  operation: { kind: 'escalation', name: 'approval.escalate' },
  requirement: 'human',
  source: 'Escalation',
  title: 'Rotate the production signing key before release?',
  summary: 'The release assistant asked for an owner decision before rotating the key.',
  details: [
    { label: 'Target', value: 'release/signing-key-2026' },
    { label: 'Risk', value: 'Release pipelines pause for about 2 minutes during cutover.' },
    { label: 'Agent evidence: deploysInFlight', value: 'None in the last 30 minutes' },
  ],
  artifacts: [{ path: 'evidence/key-rotation-plan.md', label: 'key-rotation-plan.md' }],
  pinnedArtifacts: [
    {
      approvalId: 'approval-escalation-key',
      revision: 1,
      pinIndex: 0,
      sha256: 'ab'.repeat(32),
      sizeBytes: 6_144,
      label: 'key-rotation-plan.md',
      path: 'evidence/key-rotation-plan.md',
      role: 'evidence',
      origin: 'assistant',
    },
  ],
  pinnedEvidenceCount: 1,
  canDecide: true,
  ownerOnly: true,
  revision: 1,
  state: 'pending',
};

/** Requests from two computers sharing one queue, each labelled with its computer. */
export const multiHostCards: readonly HomeApproval[] = [
  { sessionId: 'session-release', card: { ...reportCard, hostLabel: 'Studio Mac' } },
  {
    sessionId: 'session-weekly-laptop',
    card: { ...askCard, sessionName: 'Weekly report', workspaceName: 'agiflow', hostLabel: 'Travel laptop' },
  },
];

/** Requests filtered to one workspace on its dashboard. */
export const workspaceCards: readonly HomeApproval[] = [
  { sessionId: 'session-release', card: reportCard },
  {
    sessionId: 'session-inbox',
    card: {
      ...mcpDeleteCard,
      sessionName: 'Inbox triage',
      workspaceName: 'po-studio',
      workspaceId: 'workspace-po-studio',
    },
  },
];

export function approvalVoiceFixture(current: ApprovalCardWire, armed?: Pick<ApprovalCardWire, 'id' | 'revision'>) {
  const card = { hostId: 'host', sessionId: 'session', approvalId: current.id, revision: current.revision };
  const source: ApprovalVoiceHintSource = {
    scope: 'card',
    subscribe: () => () => undefined,
    isActive: (target) =>
      target.hostId === card.hostId &&
      target.sessionId === card.sessionId &&
      target.approvalId === armed?.id &&
      target.revision === armed.revision,
  };
  return { card, sources: [source] };
}

export const desktopCard: ApprovalCardWire = {
  id: 'live-action',
  toolCallId: 'live-step',
  revision: 1,
  state: 'pending',
  requirement: 'human',
  ownerOnly: true,
  operation: { kind: 'grant', name: 'live_desktop.high_impact_act' },
  title: 'Approve Live Desktop action',
  summary: 'Allow one text entry in this window.',
};
export const desktopDetails = {
  revision: desktopCard.revision,
  liveReviewId: 'review-demo',
  target: { applicationName: 'Notes', windowTitle: 'Weekly update' },
  label: 'Draft <body>',
  role: 'Text area',
  action: { kind: 'type', text: 'Review **May** totals' },
};
export const desktopSource: import('./liveReview').LiveSource = {
  sessionId: 'demo',
  send: () => {},
  replies: {
    subscribe(listener) {
      listener('demo', desktopCard.id, desktopDetails);
      return () => {};
    },
  },
};
