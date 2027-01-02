import type { AssistantProgress } from '@agimon-ai/po-core/apiContracts';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';

import { ProgressDetail, ProgressLine } from './AssistantProgressView';

const meta = { title: 'Web/OrganizationChart/ProgressRuntime', tags: ['style-system', 'mockup'] };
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

function Frame({ dark = false }: { dark?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <main
      style={{ ...(theme ? themeCssVariables(theme) : {}), colorScheme: dark ? 'dark' : 'light' }}
      className="min-h-screen w-screen bg-po-bg p-4 font-sans text-sm text-po-text"
    >
      <div className="mx-auto max-w-md space-y-4">
        <ProgressLine progress={progress} />
        <ProgressDetail progress={progress} result={undefined} open={() => undefined} />
      </div>
    </main>
  );
}

export const Playground = { render: () => <Frame /> };
export const Today = Playground;
export const TodayDark = { render: () => <Frame dark /> };
