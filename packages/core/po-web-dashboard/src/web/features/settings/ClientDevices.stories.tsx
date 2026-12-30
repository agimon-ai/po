import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { useState, type CSSProperties } from 'react';

import { ClientDevicesView, type ClientDeviceRow } from './ClientDevicesView';

const meta = { title: 'Web/Client devices', tags: ['style-system'] };
export default meta;
type State = 'directory' | 'validation' | 'rename' | 'failure' | 'loading' | 'empty' | 'older';
const devices: ClientDeviceRow[] = [
  { deviceId: 'local', deviceName: 'Mac · Chrome', description: 'Web · macOS · Seen just now' },
  { deviceId: 'phone', deviceName: 'iPhone', description: 'iOS · Seen 2 minutes ago' },
  { deviceId: 'desk', deviceName: 'Desk Mac', description: 'Desktop · Offline · Last seen yesterday at 16:30' },
];
const olderDevices: ClientDeviceRow[] = [
  { deviceId: 'old-1', deviceName: 'Mac · Chrome', description: 'Web · Mac · Chrome · Last seen 6 days ago' },
  { deviceId: 'old-2', deviceName: 'Mac · Safari', description: 'Web · Mac · Safari · Last seen 9 days ago' },
];
// Registry snapshot on Studio Mac, fixed at 2026-09-01 10:00 UTC. Offline is last-seen information, not trust.
function Target({ state = 'directory', dark = false }: { state?: State; dark?: boolean }) {
  const [name, setName] = useState(state === 'validation' ? '' : 'Mac · Chrome');
  const [renameName, setRenameName] = useState(
    state === 'rename' || state === 'failure' ? 'Travel phone' : 'Mac · Chrome',
  );
  const [editing, setEditing] = useState<ClientDeviceRow | undefined>(
    state === 'rename' || state === 'failure' ? devices[1] : undefined,
  );
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen bg-po-bg p-6 text-po-text font-sans"
    >
      <ClientDevicesView
        hostLabel="Studio Mac"
        deviceId="local"
        defaultName="Mac · Chrome"
        name={name}
        onNameChange={setName}
        devices={state === 'empty' ? [] : devices}
        olderDevices={state === 'older' ? olderDevices : undefined}
        status={state === 'loading' ? 'loading' : 'ready'}
        editing={editing}
        renameName={renameName}
        onRenameNameChange={setRenameName}
        onRename={(device) => {
          setEditing(device);
          setRenameName(device.deviceName);
        }}
        onCancel={() => setEditing(undefined)}
        onSave={() => undefined}
        onSaveRename={() => undefined}
        renameError={
          state === 'failure' ? 'The name could not be saved. Your edit is still here. Try again.' : undefined
        }
      />
    </div>
  );
}
export const Playground = { render: () => <Target /> };
export const DirectoryDark = { render: () => <Target dark /> };
export const NameValidation = { render: () => <Target state="validation" /> };
export const RenameAnother = { render: () => <Target state="rename" /> };
export const RenameFailure = { render: () => <Target state="failure" /> };
export const Loading = { render: () => <Target state="loading" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const OlderFolded = { render: () => <Target state="older" /> };
