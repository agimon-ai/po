import {
  Badge,
  Button,
  EmptyState,
  ListRow,
  MessageIcon,
  Panel,
  SheetDescription,
  TaskIcon,
  WorkflowIcon,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';

import type { NativeDashboardTile } from '../components/DashboardTiles';
import { type DesignScheme, PhoneFrame } from './designFrame';
import { WorkspaceScreen } from './WorkspaceScreen';

const tiles: NativeDashboardTile[] = [
  {
    key: 'agiflow',
    title: 'Agiflow',
    size: 'wide',
    Icon: TaskIcon,
    onOpen: () => undefined,
    body: <ListRow title="Website launch" description="Two tasks in progress" />,
  },
  {
    key: 'mail',
    title: 'Unsendbox',
    size: 'small',
    body: <ListRow title="Inbox" description="Nothing needs your eye" />,
  },
  {
    key: 'search',
    title: 'Search Console',
    size: 'small',
    body: <ListRow title="Search traffic" description="agiflow.io" />,
  },
];

export const meta = {
  title: 'Native/Design/Workspace',
  component: WorkspaceScreen,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceScreen state="ready" tiles={tiles} />
    </PhoneFrame>
  ),
};
export const Light = Playground;
export const Dark = {
  render: () => (
    <PhoneFrame scheme="dark">
      <WorkspaceScreen state="ready" tiles={tiles} />
    </PhoneFrame>
  ),
};
export const Empty = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceScreen state="ready" />
    </PhoneFrame>
  ),
};
export const Loading = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceScreen state="loading" />
    </PhoneFrame>
  ),
};
export const Offline = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceScreen state="offline" />
    </PhoneFrame>
  ),
};
export const Missing = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceScreen state="missing" />
    </PhoneFrame>
  ),
};
export const Failed = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceScreen state="error" error="This computer could not verify the workspace tiles." />
    </PhoneFrame>
  ),
};

function ReportingTarget({
  scheme,
  narrow,
  canReadConfig,
}: {
  scheme: DesignScheme;
  narrow?: boolean;
  canReadConfig?: boolean;
}) {
  const [showChart, setShowChart] = useState(false);
  const summary = (
    <>
      <ListRow title="Coordinator seat" description="Assigned to Rowan (Dormant)" />
      <ListRow
        title="Reports to"
        description={<SheetDescription>Reporting to Platform is paused. Home has not taken over.</SheetDescription>}
      />
      <ListRow
        title="Repository declaration"
        description={
          <SheetDescription>
            {canReadConfig ? 'Unknown workspace: release-automation.' : 'Coordination details unavailable.'}
          </SheetDescription>
        }
      />
    </>
  );
  const reporting: NativeDashboardTile = {
    key: 'organization-and-reporting',
    title: 'Organization and reporting',
    size: 'wide',
    onOpen: () => setShowChart(true),
    body: summary,
  };
  return (
    <PhoneFrame scheme={scheme} width={narrow ? 320 : 402} fontScale={narrow ? 1.5 : 1}>
      {showChart ? (
        <Panel>
          <ListRow title="Organization chart" description="Studio Mac · Build workspace" selected />
          {summary}
          <Button variant="ghost" size="card" onPress={() => setShowChart(false)}>
            Back to workspace
          </Button>
        </Panel>
      ) : (
        <WorkspaceScreen state="ready" tiles={[reporting, ...tiles]} />
      )}
    </PhoneFrame>
  );
}

export const ReportingLight = { render: () => <ReportingTarget scheme="light" canReadConfig /> };
export const ReportingDark = { render: () => <ReportingTarget scheme="dark" canReadConfig /> };
export const ReportingNarrowLight = { render: () => <ReportingTarget scheme="light" narrow canReadConfig /> };
export const ReportingNarrowDark = { render: () => <ReportingTarget scheme="dark" narrow canReadConfig /> };
export const ReportingRestricted = { render: () => <ReportingTarget scheme="dark" narrow /> };

const emptyTiles: NativeDashboardTile[] = [
  {
    key: 'agiflow',
    title: 'Agiflow',
    Icon: WorkflowIcon,
    size: 'wide',
    body: (
      <EmptyState
        title="No queues yet"
        description="Queues from Agiflow will appear here."
        style={{ flex: 0, flexBasis: 'auto' }}
      >
        <Button variant="outline" onPress={() => undefined}>
          Open Agiflow
        </Button>
      </EmptyState>
    ),
  },
  {
    key: 'calendar',
    title: 'Calendar',
    Icon: TaskIcon,
    size: 'wide',
    body: (
      <EmptyState
        title="Nothing scheduled"
        description="Scheduled prompts and workflows will appear here."
        style={{ flex: 0, flexBasis: 'auto' }}
      >
        <Button variant="outline" onPress={() => undefined}>
          Open Calendar
        </Button>
      </EmptyState>
    ),
  },
  {
    key: 'unsendbox',
    title: 'Unsendbox',
    Icon: MessageIcon,
    size: 'wide',
    body: (
      <EmptyState
        title="Choose a mailbox"
        description="Choose which mailboxes Po can use."
        style={{ flex: 0, flexBasis: 'auto' }}
      >
        <Badge tone="green">Account connected</Badge>
        <Button variant="outline" onPress={() => undefined}>
          Choose mailboxes
        </Button>
      </EmptyState>
    ),
  },
];
export const CompactAppsDark = {
  render: () => (
    <PhoneFrame scheme="dark">
      <WorkspaceScreen state="ready" tiles={emptyTiles} />
    </PhoneFrame>
  ),
};
export const CompactAppsLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceScreen state="ready" tiles={emptyTiles} />
    </PhoneFrame>
  ),
};
