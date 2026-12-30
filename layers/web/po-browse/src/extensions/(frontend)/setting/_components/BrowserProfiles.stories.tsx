/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { useEffect, type ReactNode } from 'react';

import type { BrowserProfileSummary } from '../../../../types/browserProfiles';
import { BrowserProfilesView } from './BrowserProfilesView';

const meta = {
  title: 'Browser/BrowserProfiles',
  component: BrowserProfilesView,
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
  profile('shopping'),
];

function Surface({ dark = true, children }: { dark?: boolean; children: ReactNode }) {
  useEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  return <div className="w-[880px] bg-po-bg p-6">{children}</div>;
}

export const Playground = {
  render: () => (
    <Surface>
      <BrowserProfilesView profiles={PROFILES} />
    </Surface>
  ),
};

export const MenuOpen = {
  render: () => (
    <Surface>
      <BrowserProfilesView profiles={PROFILES} openMenu="github" />
    </Surface>
  ),
};

export const ConfirmDelete = {
  render: () => (
    <Surface>
      <BrowserProfilesView profiles={PROFILES} confirming="github" />
    </Surface>
  ),
};

export const InUse = {
  render: () => (
    <Surface>
      <BrowserProfilesView
        profiles={PROFILES}
        deleteError="This profile is open in a browser. Close it, then delete it."
      />
    </Surface>
  ),
};

export const LoadError = {
  render: () => (
    <Surface>
      <BrowserProfilesView loadError="The request did not reach Po on your computer." onRetry={() => undefined} />
    </Surface>
  ),
};

export const Loading = {
  render: () => (
    <Surface>
      <BrowserProfilesView />
    </Surface>
  ),
};

export const Empty = {
  render: () => (
    <Surface>
      <BrowserProfilesView profiles={[]} />
    </Surface>
  ),
};

export const Light = {
  render: () => (
    <Surface dark={false}>
      <BrowserProfilesView profiles={PROFILES} />
    </Surface>
  ),
};
