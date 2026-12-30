/*
 * The phone's Decisions section. Fixtures are fixed so every render is the same.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState, type ReactNode } from 'react';
import { ScrollView } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type { PlanDecision, PlanDecisionsView } from '../../../../../../types/planDecisions';
import { draftFor, type PlanDecisionDraft } from '../_lib/planDecisions';
import { PlanDecisions } from './PlanDecisions.native';

const CURRENT = 'rev-b7e2';
const EARLIER = 'rev-a41c';

const storageAgent: PlanDecision = {
  id: 'd1',
  topic: 'Decision storage',
  decision: 'Keep decisions in a JSON sidecar beside the plan file.',
  rationale: 'The plan stays readable markdown and the sidecar diffs cleanly.',
  alternatives: ['Front matter inside the plan', 'A table in the session database'],
  author: 'agent',
  revision: EARLIER,
  recordedAt: '2024-05-14T09:10:00.000Z',
};
const storagePerson: PlanDecision = {
  id: 'd4',
  topic: 'Decision storage',
  decision: 'Keep the sidecar, but write it atomically through a temp file.',
  rationale: 'A crash mid-write must not leave a half file the next turn reads.',
  author: 'person',
  supersedesId: 'd1',
  revision: CURRENT,
  recordedAt: '2024-05-14T10:02:00.000Z',
};
const corrections: PlanDecision = {
  id: 'd2',
  topic: 'Correction model',
  decision: 'A correction posts a new record that supersedes the old one.',
  rationale: 'History stays intact, so a reader can see what changed and why.',
  alternatives: ['Edit the record in place'],
  author: 'agent',
  revision: EARLIER,
  recordedAt: '2024-05-14T09:12:00.000Z',
};
const scope: PlanDecision = {
  id: 'd3',
  topic: 'Phone parity',
  decision: 'Ship the Decisions section on web and phone in the same step.',
  rationale: 'The repository requires web and native parity for every panel.',
  author: 'agent',
  revision: CURRENT,
  recordedAt: '2024-05-14T09:40:00.000Z',
};

const ACTIVE: PlanDecisionsView = {
  decisions: [storageAgent, corrections, scope, storagePerson],
  active: [storagePerson, corrections, scope],
  revision: CURRENT,
};
const EMPTY: PlanDecisionsView = { decisions: [], active: [], revision: CURRENT };
const CORRECTING: PlanDecisionDraft = {
  supersedesId: 'd2',
  topic: 'Correction model',
  decision: 'Corrections supersede, and the panel shows who made each one.',
  rationale: '',
};

interface TargetProps {
  view?: PlanDecisionsView;
  loading?: boolean;
  error?: string;
  draft?: PlanDecisionDraft;
  historyOpen?: boolean;
}

function Target({ view, loading, error, draft: initialDraft, historyOpen }: TargetProps) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <PlanDecisions
      {...(view === undefined ? {} : { view })}
      {...(loading === undefined ? {} : { loading })}
      {...(error === undefined ? {} : { error })}
      {...(draft === undefined ? {} : { draft })}
      {...(historyOpen === undefined ? {} : { defaultHistoryOpen: historyOpen })}
      onRetry={() => undefined}
      onCorrect={(record) => setDraft(draftFor(record))}
      onDraftChange={setDraft}
      onSubmit={() => setDraft(undefined)}
      onCancel={() => setDraft(undefined)}
    />
  );
}

function Frame({ children }: { children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('dark');
  return (
    <PoNativeProvider>
      <ScrollView style={{ width: 393, height: 852 }} contentContainerStyle={{ padding: 16 }}>
        {children}
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Plan/PlanDecisions',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <Frame>
      <Target view={ACTIVE} />
    </Frame>
  ),
};
export const Empty = {
  render: () => (
    <Frame>
      <Target view={EMPTY} />
    </Frame>
  ),
};
export const Loading = {
  render: () => (
    <Frame>
      <Target loading />
    </Frame>
  ),
};
export const Active = {
  render: () => (
    <Frame>
      <Target view={ACTIVE} />
    </Frame>
  ),
};
export const WithHistory = {
  render: () => (
    <Frame>
      <Target view={ACTIVE} historyOpen />
    </Frame>
  ),
};
export const Correcting = {
  render: () => (
    <Frame>
      <Target view={ACTIVE} draft={CORRECTING} />
    </Frame>
  ),
};
export const Error = {
  render: () => (
    <Frame>
      <Target error="The session is unreachable." />
    </Frame>
  ),
};
