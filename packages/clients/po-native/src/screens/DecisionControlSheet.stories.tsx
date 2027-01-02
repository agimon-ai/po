import type { AssistantProgress } from '@agimon-ai/po-core/apiContracts';
import { View } from 'react-native';

import { DecisionControlSheet } from './DecisionControlSheet';
import { PhoneFrame, type DesignScheme } from './designFrame';
import type { OrgInspectorTarget } from './orgTreeModel';

const meta = {
  title: 'Native/Organization chart/Decision control',
  component: DecisionControlSheet,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

const progress: AssistantProgress = {
  asOf: 1_798_848_000_000,
  timeZone: 'UTC',
  coverage: 'complete',
  today: { completedTasks: 3, verifiedRoutineCredits: 2 },
  thisWeek: { completedTasks: 17, verifiedRoutineCredits: 8 },
  outstanding: {
    inProgress: 2,
    awaitingReturn: 1,
    overdue: 0,
    actionableBlockers: 0,
    delegationSummaries: [],
    actionRefs: [
      {
        kind: 'approval',
        sessionId: 'release',
        id: 'notes',
        expectedRevision: 3,
        title: 'Publish release notes?',
        details: [
          { label: 'Destination', value: 'Public changelog' },
          { label: 'Draft', value: '42' },
        ],
        canResolve: true,
      },
      { kind: 'measurement_unavailable', positionId: 'release', count: 1 },
    ],
  },
};

const target: OrgInspectorTarget = {
  id: 'release',
  kind: 'member',
  hostId: 'studio',
  hostName: 'Studio',
  name: 'Tuck',
  role: 'Release',
  workspaceId: 'release',
  workspaceName: 'Release',
  sessionId: 'release',
  dormant: false,
  unassigned: false,
  coordinates: [],
  workspaceAssistants: [],
  pendingReviewCount: 0,
  progress,
};
const second: AssistantProgress = {
  ...progress,
  outstanding: {
    ...progress.outstanding,
    actionRefs: [
      ...progress.outstanding.actionRefs,
      {
        kind: 'user_feedback',
        sessionId: 'release',
        id: 'audience',
        expectedRevision: 1,
        title: 'Who should read this first?',
        canResolve: false,
      },
    ],
  },
};

function Frame({ scheme = 'light', several = false }: { scheme?: DesignScheme; several?: boolean }) {
  return (
    <PhoneFrame scheme={scheme} width={360} height={800}>
      <View style={{ flex: 1 }} />
      <DecisionControlSheet
        open
        onOpenChange={() => undefined}
        onPivot={() => undefined}
        onOpenSession={() => undefined}
        openActionTarget={() => undefined}
        target={several ? { ...target, progress: second } : target}
      />
    </PhoneFrame>
  );
}

export const Playground = { render: () => <Frame /> };
export const Today = { render: () => <Frame /> };
export const TodayDark = { render: () => <Frame scheme="dark" /> };
export const SeveralRequests = { render: () => <Frame several /> };
