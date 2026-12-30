import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { DesktopPermission, DesktopPermissionStates } from '../../../../types/desktopPermissions';
import { DesktopPermissionsView, type DesktopPermissionsViewState } from './DesktopPermissionsView';

/**
 * Design target for the Permissions settings page. The frame mirrors the host's
 * SettingsPanelHost header; everything below it is the panel. Fixtures only: asking
 * flips a row to Allowed locally, the real page asks macOS through Desktop.
 */

const MIXED: DesktopPermissionStates = {
  accessibility: 'granted',
  'screen-recording': 'not-determined',
  microphone: 'denied',
  automation: 'per-app',
  'input-monitoring': 'not-determined',
  'full-disk-access': 'denied',
};

const ALL_ALLOWED: DesktopPermissionStates = {
  accessibility: 'granted',
  'screen-recording': 'granted',
  microphone: 'granted',
  automation: 'per-app',
  'input-monitoring': 'granted',
  'full-disk-access': 'granted',
};

function Frame({ initial, remote = false }: { initial: DesktopPermissionsViewState; remote?: boolean }) {
  const [state, setState] = useState(initial);
  const ask = (permission: DesktopPermission) =>
    setState((current) =>
      current.status === 'ready' ? { ...current, states: { ...current.states, [permission]: 'granted' } } : current,
    );
  return (
    <div className="min-h-screen w-screen min-w-0 bg-po-bg px-4 py-6 sm:px-8 sm:py-10 font-sans text-po-text">
      <div className="mx-auto flex w-full max-w-[720px] flex-col">
        <SettingsPage>
          <SettingsHeader>
            <SettingsTitle>Permissions</SettingsTitle>
            <SettingsDescription>What Po may do on this Mac</SettingsDescription>
          </SettingsHeader>
          <DesktopPermissionsView state={state} remote={remote} onAsk={ask} onRefresh={() => setState(initial)} />
        </SettingsPage>
      </div>
    </div>
  );
}

const meta = {
  title: 'Computer use/Permissions settings',
  component: DesktopPermissionsView,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED }} />,
};
export const AllAllowed = {
  render: () => <Frame initial={{ status: 'ready', states: ALL_ALLOWED }} />,
};
export const WaitingForMacOs = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED, asking: 'microphone' }} />,
};
export const FromPairedDevice = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED }} remote />,
};
export const WithoutDesktop = {
  render: () => <Frame initial={{ status: 'unavailable' }} />,
};
export const CouldNotRead = {
  render: () => (
    <Frame
      initial={{
        status: 'error',
        error: 'Desktop permission request timed out.',
      }}
    />
  ),
};

export const InputMonitoringDenied = {
  render: () => <Frame initial={{ status: 'ready', states: { ...MIXED, 'input-monitoring': 'denied' } }} />,
};
