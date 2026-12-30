import { WorkflowIcon } from '@agimon-ai/po-native-components';
import type { HomeActivityItem, HomeActivityModel } from '@agimon-ai/po-web-dashboard/core';
import { defaultRailWorkspaces } from '@agimon-ai/po-web-dashboard/testing';

import { PhoneFrame, type DesignScheme } from './designFrame';
import { HomeScreen } from './HomeScreen';
import { HostMenuButton } from './HostDrawer';

const noop = () => undefined;

/** Two paired computers: one Home, each row tagged with the computer it came from. */
function activity(offline: boolean): HomeActivityModel {
  const today: HomeActivityItem[] = [
    {
      id: 'notes',
      at: '09:52',
      name: 'notes',
      outcome: 'Waiting for your input',
      tone: 'magenta',
      actor: { name: 'Ponytail' },
      branch: 'main',
      host: 'MacBook Pro',
      target: { sessionId: 'mbp/notes' },
    },
    {
      id: 'nightly',
      at: '09:38',
      name: 'Nightly build',
      outcome: 'Failed: the test step exited with code 1',
      tone: 'red',
      icon: WorkflowIcon as unknown as HomeActivityItem['icon'],
      source: 'Workflows',
      host: 'Studio Mac',
      target: { sessionId: 'studio/garden', destination: 'workflows' },
    },
  ];
  return {
    summary: 'Po is working on one thing. One thing would like your eye, whenever you are ready.',
    activity: offline ? today.slice(0, 1) : today,
    earlier: false,
    waiting: [
      {
        id: 'notes',
        name: 'notes',
        detail: 'Waiting for your input',
        waited: '8m',
        actor: { name: 'Ponytail' },
        host: 'MacBook Pro',
        target: { sessionId: 'mbp/notes' },
      },
    ],
    coverage: offline
      ? 'Each item shows its latest state. MacBook Pro: Checked 2 of 2 sources at 09:41. Studio Mac: Tasks and Workflows could not be read. Sessions are still shown.'
      : 'Each item shows its latest state. MacBook Pro: Checked 2 of 2 sources at 09:41. Studio Mac: Checked 2 of 2 sources at 09:41.',
  };
}

function Target({ scheme = 'light', offline = false }: { scheme?: DesignScheme; offline?: boolean }) {
  return (
    <PhoneFrame scheme={scheme}>
      <HomeScreen
        workspaces={defaultRailWorkspaces()}
        sentFromPhone
        onOpenSession={noop}
        activity={activity(offline)}
        onRefresh={noop}
        hostMenu={<HostMenuButton label="All hosts" onPress={noop} />}
      />
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target /> };
export const TwoComputersLight = Playground;
export const TwoComputersDark = { render: () => <Target scheme="dark" /> };
export const OneComputerOffline = { render: () => <Target offline /> };
export const homeComputersMeta = {
  title: 'Native/Design/Home computers',
  tags: ['style-system', 'mockup', 'native'],
};
export default homeComputersMeta;
