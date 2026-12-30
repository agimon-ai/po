import { CalendarIcon, FolderIcon, RailItem, UsersIcon } from '@agimon-ai/po-native-components';

import { PhoneFrame, type DesignScheme } from './designFrame';
import { HostDrawer, type DrawerHost } from './HostDrawer';

const noop = () => undefined;
const HOSTS: DrawerHost[] = [
  { id: 'studio', label: 'Studio Mac', address: 'studio.example.com', online: true, waiting: 1 },
  { id: 'mbp', label: 'MacBook Pro', address: 'macbook.example.com', online: true, waiting: 2 },
  { id: 'travel', label: 'Travel Mac', address: 'travel-calm.trycloudflare.com', online: false, waiting: 0 },
];

// The Po menu rows as Calendar, Space and the host's Team row draw them in the app.
const MENU = (
  <>
    <RailItem icon={CalendarIcon} label="Calendar" onPress={noop} />
    <RailItem icon={FolderIcon} label="Space" onPress={noop} />
    <RailItem icon={UsersIcon} label="Team" onPress={noop} />
  </>
);

/** The host drawer open over a tab: the Po menu, All hosts, each host with its waiting count, then add and manage. */
function Target({
  scheme = 'light',
  scope,
  menu = false,
  hosts = HOSTS,
}: {
  scheme?: DesignScheme;
  scope?: string;
  menu?: boolean;
  hosts?: DrawerHost[];
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <HostDrawer
        open
        onClose={noop}
        hosts={hosts}
        {...(scope ? { scope } : {})}
        onScope={noop}
        onAdd={noop}
        onManage={noop}
        {...(menu ? { menu: MENU } : {})}
      />
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target /> };
export const AllHostsLight = Playground;
export const AllHostsDark = { render: () => <Target scheme="dark" /> };
export const OneHostLight = { render: () => <Target scope="studio" /> };
// Matches the approved target in tmp/design-evidence/native-drawer-menu-2026-11-16.
export const MenuDark = { render: () => <Target scheme="dark" menu /> };
export const MenuLight = { render: () => <Target menu /> };
const linked = [
  { id: 'cloud', label: 'Po Cloud', address: 'cloud.example.com', online: true, waiting: 0 },
  { ...HOSTS[0]!, address: 'cloud.example.com' },
  { ...HOSTS[1]!, address: 'cloud.example.com', online: false, waiting: 0 },
];
export const LinkedComputersLight = { render: () => <Target hosts={linked} menu /> };
export const LinkedComputersDark = { render: () => <Target hosts={linked} scheme="dark" menu /> };
export const ConnectingDark = {
  render: () => (
    <Target
      scheme="dark"
      hosts={[
        ...HOSTS,
        {
          id: 'staging',
          label: 'Staging',
          address: 'staging.example.com',
          online: false,
          connecting: true,
          waiting: 0,
        },
      ]}
    />
  ),
};
const needsUpdate = [HOSTS[0]!, { ...HOSTS[1]!, online: false, statusLabel: 'Needs update' }, HOSTS[2]!];
export const NeedsUpdateLight = { render: () => <Target hosts={needsUpdate} menu /> };
export const NeedsUpdateDark = { render: () => <Target hosts={needsUpdate} scheme="dark" menu /> };
export const hostDrawerMeta = {
  title: 'Native/Design/Host drawer',
  tags: ['style-system', 'mockup', 'native'],
};
export default hostDrawerMeta;
