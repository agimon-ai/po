import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects, framed like the host's SettingsPanelHost. Fixtures are fixed, and so is the time zone, so
 * the reset time renders the same everywhere.
 */
import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

import type { RemoteBrowserStatus } from '../../../../types/remoteBrowser';
import { RemoteBrowserSettingsView, type RemoteBrowserSettingsViewProps } from './RemoteBrowserSettingsView';

const meta = {
  title: 'Browser/RemoteBrowserSettings',
  component: RemoteBrowserSettingsView,
  tags: ['style-system', 'web'],
};

export default meta;

const STATUS: RemoteBrowserStatus = {
  enabled: true,
  usedSeconds: 2551,
  limitSeconds: 3600,
  open: 1,
  openLimit: 2,
  idleSeconds: 180,
  resetsAt: '2026-11-14T00:00:00.000Z',
};

function Page({ dark = false, ...props }: RemoteBrowserSettingsViewProps & { dark?: boolean }) {
  useEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  return (
    <div className="w-[880px] bg-po-bg p-6">
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>Browser</SettingsTitle>
          <SettingsDescription>The browser Po uses for web tasks, and how long your sign-ins last.</SettingsDescription>
        </SettingsHeader>
        <RemoteBrowserSettingsView timeZone="Australia/Sydney" {...props} />
      </SettingsPage>
    </div>
  );
}

export const Playground = { render: () => <Page status={STATUS} /> };
export const Dark = { render: () => <Page dark status={STATUS} /> };
export const UsedUp = { render: () => <Page status={{ ...STATUS, usedSeconds: 3616, open: 0 }} /> };
export const Loading = { render: () => <Page loading /> };
export const LoadFailed = {
  render: () => <Page error="Po could not read today's browser use. Your sessions are not affected." />,
};
export const TurnedOff = { render: () => <Page status={{ ...STATUS, enabled: false, usedSeconds: 0, open: 0 }} /> };
