import { PhoneFrame, type DesignScheme } from './designFrame';
import { SettingsScreen } from './SettingsScreen';

const noop = () => undefined;
const REMOTE = {
  status: 'on',
  publicUrl: 'https://po-studio.example.test',
  devices: [],
  pending: [],
  trustedDevices: [],
  settings: { tunnel: { kind: 'named', hostname: 'po-studio.example.test', name: 'po' } },
} as unknown as NonNullable<Parameters<typeof SettingsScreen>[0]['remote']>;
const COMPUTERS: readonly { id: string; label: string; online: boolean; status?: string }[] = [
  { id: 'mbp', label: 'MacBook Pro', online: true, status: 'Online' },
  { id: 'studio', label: 'Studio Mac', online: true, status: 'Online' },
];
const CHOOSER_COMPUTERS: readonly { id: string; label: string; online: boolean; status?: string }[] = [
  { id: 'mbp', label: 'MacBook Pro', online: true, status: 'Online' },
  { id: 'studio', label: 'Studio Mac', online: false, status: 'Connecting' },
  { id: 'mini', label: 'Mac mini', online: true, status: 'Needs update' },
  { id: 'home', label: 'Home Mac', online: false, status: 'Offline' },
];

/** Two paired computers: the computer-owned sections follow the one chosen in the host drawer. */
function Target({
  scheme = 'light',
  computers = COMPUTERS,
  computer = 'studio',
}: {
  scheme?: DesignScheme;
  computers?: readonly { id: string; label: string; online: boolean; status?: string }[];
  /** Absent: All hosts, so only this phone's settings. */
  computer?: string;
}) {
  // An offline computer reports nothing, so its rows show no stale counts.
  const online = computers.find(({ id }) => id === computer)?.online !== false;
  return (
    <PhoneFrame scheme={scheme}>
      <SettingsScreen
        hostAddress="Studio Mac"
        {...(computer && online ? { providers: '2 connected', mcpServers: '1 server', remote: REMOTE } : {})}
        appearance="Match iPhone"
        computers={computers}
        {...(computer ? { computer } : computers.length > 1 ? { phoneOnly: true, onChooseComputer: noop } : {})}
        onOpen={noop}
        onOpenComputer={noop}
      />
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target /> };
export const TwoComputersLight = Playground;
export const TwoComputersDark = { render: () => <Target scheme="dark" /> };
export const SingleComputer = { render: () => <Target computers={[]} computer="" /> };
export const ComputerOffline = {
  render: () => <Target computers={[COMPUTERS[0]!, { ...COMPUTERS[1]!, online: false, status: 'Offline' }]} />,
};
export const AllHostsLight = { render: () => <Target computers={CHOOSER_COMPUTERS} computer="" /> };
export const AllHostsDark = { render: () => <Target computers={CHOOSER_COMPUTERS} computer="" scheme="dark" /> };
export const settingsComputersMeta = {
  title: 'Native/Design/Settings computers',
  tags: ['style-system', 'native'],
};
export default settingsComputersMeta;
