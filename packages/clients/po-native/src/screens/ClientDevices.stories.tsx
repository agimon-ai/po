import { useState } from 'react';

import { ClientDevicesView, type NativeDeviceRow } from './ClientDevicesView';
import { PhoneFrame } from './designFrame';

export const clientDevicesMeta = { title: 'Native/Design/Client devices', tags: ['style-system', 'mockup', 'native'] };
export default clientDevicesMeta;
type State = 'directory' | 'validation' | 'rename' | 'failure' | 'loading' | 'empty' | 'error';
const devices = ['iPhone', 'Mac · Chrome', 'Desk Mac'].map((deviceName, index) => ({
  deviceId: String(index),
  deviceName,
  description: ['iOS · Seen just now', 'Web · Seen 2 minutes ago', 'Desktop · Offline · Seen yesterday at 16:30'][
    index
  ]!,
}));
function Target({ state = 'directory', dark = false }: { state?: State; dark?: boolean }) {
  const [name, setName] = useState(state === 'validation' ? '' : 'iPhone');
  const [renameName, setRenameName] = useState('Travel phone');
  const [editing, setEditing] = useState<NativeDeviceRow | undefined>(
    state === 'rename' || state === 'failure' ? devices[1] : undefined,
  );
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'}>
      <ClientDevicesView
        hostLabel="Studio Mac"
        deviceId="0"
        defaultName="iPhone"
        name={name}
        onNameChange={setName}
        devices={state === 'empty' || state === 'loading' || state === 'error' ? [] : devices}
        status={state === 'loading' ? 'loading' : state === 'error' ? 'error' : 'ready'}
        {...(state === 'error' ? { error: 'Po could not reach this computer. Check it is on, then try again.' } : {})}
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
        onRetry={() => undefined}
        renameError={
          state === 'failure' ? 'The name could not be saved. Your edit is still here. Try again.' : undefined
        }
      />
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target /> };
export const DirectoryDark = { render: () => <Target dark /> };
export const NameValidation = { render: () => <Target state="validation" /> };
export const RenameAnother = { render: () => <Target state="rename" /> };
export const RenameFailure = { render: () => <Target state="failure" /> };
export const Loading = { render: () => <Target state="loading" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const LoadFailed = { render: () => <Target state="error" /> };
