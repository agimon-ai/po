import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. Runs are seeded straight into the store, so
 * the panel renders its live code path without a hub.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { workflows } from '../_lib/workflowsStore';
import {
  earlier,
  failed,
  NOW,
  paused,
  running,
  starting,
  succeeded,
  waiting,
} from '../dock/_components/workflowDock.fixtures';
import { WorkflowsPanel } from './WorkflowsPanel';

const FLEET = 'workflows-panel-fleet';
const FLEET_PENDING = 'workflows-panel-fleet-pending';
const EMPTY = 'workflows-panel-empty';

const fleetRuns = [
  ...[running, paused, waiting, failed].map((run) => ({ ...run, ownerSessionId: FLEET })),
  // Handed to its own workflow session: the card opens that session instead.
  { ...starting, runKey: 'delegated-1', displayName: 'docs-refresh', ownerSessionId: 'workflow-session-9' },
  ...[succeeded, earlier].map((run) => ({ ...run, ownerSessionId: FLEET })),
];

workflows.update(FLEET, (current) => ({
  ...current,
  runs: fleetRuns,
}));

workflows.update(FLEET_PENDING, (current) => ({
  ...current,
  runs: fleetRuns.map((run) => ({ ...run, ownerSessionId: FLEET_PENDING })),
  pendingLaunch: {
    workflowPath: '.po/workflows/release.workflow.yaml',
    line: '/workflow .po/workflows/release.workflow.yaml',
    requestedAt: NOW - 18_000,
    knownRuns: [],
  },
}));

function Frame({
  sessionId,
  widthClass = 'w-[960px]',
  scheme = 'light',
}: {
  sessionId: string;
  widthClass?: string;
  scheme?: 'light' | 'dark';
}) {
  return (
    <div className={`flex h-[720px] ${widthClass} overflow-hidden bg-po-bg`}>
      {scheme === 'dark' ? <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style> : null}
      <WorkflowsPanel {...slotPropsFixture({ sessionId }).props} sessionContext={{ sessionId }} now={NOW} />
    </div>
  );
}

const meta = {
  title: 'Workflow/WorkflowsPanel',
  component: WorkflowsPanel,
  tags: ['style-system'],
};

export default meta;

/** Every state the filters split: running, paused, waiting on approval, failed, delegated and finished. */
export const Fleet = { render: () => <Frame sessionId={FLEET} /> };

/** Responsive 393px phone width with pending launch indicator and waiting filter chip. */
export const FleetPhone = {
  tags: ['mockup'],
  render: () => <Frame sessionId={FLEET_PENDING} widthClass="w-[393px]" />,
};

/** Dark mode fleet view. */
export const FleetDark = {
  tags: ['mockup'],
  render: () => <Frame sessionId={FLEET_PENDING} scheme="dark" />,
};

/** A session that has launched nothing yet. */
export const Empty = { render: () => <Frame sessionId={EMPTY} /> };
