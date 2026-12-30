import { View } from 'react-native';

import { PhoneFrame, type DesignScheme } from './designFrame';
import { ComputerDetailView, ComputerRemovalView } from './HostsView';

const noop = () => undefined;
function Target({
  phase = 'detail',
  scheme = 'light',
  status = 'Offline',
  renameBusy = false,
  renameError,
}: {
  phase?: 'detail' | 'confirm' | 'forgotten';
  scheme?: DesignScheme;
  status?: string;
  renameBusy?: boolean;
  renameError?: string;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={{ padding: 20, gap: 16 }}>
        {phase === 'detail' ? (
          <ComputerDetailView
            label="Studio Mac"
            status={status}
            lastSeen="yesterday at 18:42"
            owner="You"
            linkedAt="12 October 2026"
            sessions={8}
            canRemove
            renameBusy={renameBusy}
            {...(renameError === undefined ? {} : { renameError })}
            onRename={noop}
            onRemove={noop}
            onForget={noop}
          />
        ) : (
          <ComputerRemovalView label="Studio Mac" phase={phase} pendingQuorum onConfirm={noop} onCancel={noop} />
        )}
      </View>
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target /> };
export const DetailLight = Playground;
export const DetailDark = { render: () => <Target scheme="dark" /> };
export const NeedsUpdate = { render: () => <Target status="Needs update" /> };
export const RenameSaving = { render: () => <Target status="Online" renameBusy /> };
export const RenameFailed = {
  render: () => <Target status="Online" renameError="Po could not rename this computer. Try again." />,
};
export const ConfirmLight = { render: () => <Target phase="confirm" /> };
export const ConfirmDark = { render: () => <Target phase="confirm" scheme="dark" /> };
export const ForgottenLight = { render: () => <Target phase="forgotten" /> };
export const ForgottenDark = { render: () => <Target phase="forgotten" scheme="dark" /> };
export const computerDetailMeta = {
  title: 'Native/Design/Computer detail',
  tags: ['style-system', 'native'],
};
export default computerDetailMeta;
