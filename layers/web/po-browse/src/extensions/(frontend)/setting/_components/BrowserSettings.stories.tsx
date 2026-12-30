/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed. The page frame mirrors the host's
 * SettingsPanelHost, which draws the heading above a package panel.
 */
import { runBrowserCallback } from '@agimon-ai/po-core/web';
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';
import { useEffect, type ReactNode } from 'react';

import type { BrowserProfileSummary } from '../../../../types/browserProfiles';
import { BrowserProfilesView } from './BrowserProfilesView';
import { BrowserSettingsPanel } from './BrowserSettingsPanel';
import { BrowserSettingsView, type BrowserSettingsViewProps } from './BrowserSettingsView';

const meta = {
  title: 'Browser/BrowserSettings',
  component: BrowserSettingsView,
  tags: ['style-system', 'mockup', 'web'],
};

export default meta;

const profile = (name: string) => ({
  name,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-28T09:00:00.000Z',
});

const PROFILES: BrowserProfileSummary[] = [
  profile('default'),
  { ...profile('github'), lastUsedAt: '2026-10-31T17:30:00.000Z' },
  profile('google-work'),
  profile('linkedin'),
];

function Frame({ dark = true, children }: { dark?: boolean; children: ReactNode }) {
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
        {children}
      </SettingsPage>
    </div>
  );
}

function Page({
  dark,
  profiles = PROFILES,
  ...props
}: Omit<BrowserSettingsViewProps, 'profiles'> & { dark?: boolean; profiles?: BrowserProfileSummary[] }) {
  return (
    <Frame dark={dark}>
      <BrowserSettingsView {...props} profiles={<BrowserProfilesView profiles={profiles} />} />
    </Frame>
  );
}

/** The connected page before the host has said whether it runs the browser locally or for the account. */
function Connected({ request }: { request: () => Promise<Response> }) {
  return (
    <Frame>
      <BrowserSettingsPanel request={request} requestWithStepUp={request} />
    </Frame>
  );
}

export const Playground = { render: () => <Page values={{}} /> };
export const Light = { render: () => <Page dark={false} values={{}} /> };
export const Configured = { render: () => <Page values={{ engine: 'cloak', fallback: 'chrome-for-testing' }} /> };
export const Saving = { render: () => <Page values={{ engine: 'cloak' }} saving /> };
export const LoadFailed = {
  render: () => <Page values={{}} loading error="The request did not reach Po on your computer." />,
};
export const NoProfiles = { render: () => <Page values={{}} profiles={[]} /> };
export const Checking = { render: () => <Connected request={() => runBrowserCallback<Response>(() => undefined)} /> };
export const Unreachable = {
  render: () => <Connected request={() => Promise.reject(new Error('The request did not reach Po.'))} />,
};
