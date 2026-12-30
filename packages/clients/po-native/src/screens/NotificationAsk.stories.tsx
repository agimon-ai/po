import { defaultRailWorkspaces } from '@agimon-ai/po-web-dashboard/testing';

import { NotificationAsk } from '../components/NotificationAsk';
import { type DesignScheme, PhoneFrame } from './designFrame';
import { HomeScreen } from './HomeScreen';

const noop = () => undefined;

function Target({
  scheme = 'light',
  blocked = false,
  notice,
}: {
  scheme?: DesignScheme;
  blocked?: boolean;
  notice?: string;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <HomeScreen
        workspaces={defaultRailWorkspaces()}
        sentFromPhone
        onOpenSession={noop}
        onRefresh={noop}
        grantNotices={<NotificationAsk blocked={blocked} notice={notice} onEnable={noop} onDismiss={noop} />}
      />
    </PhoneFrame>
  );
}

export const meta = { title: 'Native/Design/Notification ask', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const Blocked = { render: () => <Target blocked /> };
export const Failed = { render: () => <Target notice="Could not update notification permission." /> };
