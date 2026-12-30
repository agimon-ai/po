import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type {
  VaultDialog,
  VaultProtection,
  VaultSettingsEntry,
  VaultSettingsViewProps,
} from '../../../../types/vaultSettings';
import {
  emptyDraft,
  filledDraft,
  fixtureCloudEntries,
  fixtureEntries,
  fixtureErrors,
  fixtureSignedInEntries,
} from './vaultSettings.fixture';
import { VaultSettingsView } from './VaultSettingsView.native';

interface TargetProps {
  scheme?: 'light' | 'dark';
  protection?: VaultProtection | 'loading';
  account?: boolean;
  entries?: VaultSettingsEntry[] | 'loading';
  error?: string;
  query?: string;
  dialog?: VaultDialog;
  filled?: boolean;
  draftError?: VaultSettingsViewProps['draftError'];
  openMenu?: string;
  shareNew?: boolean;
}

function Target({
  scheme = 'dark',
  protection = 'keyring',
  account = false,
  entries = fixtureEntries,
  error,
  query: initialQuery = '',
  dialog: initialDialog,
  filled = false,
  draftError,
  openMenu,
  shareNew: initialShareNew = false,
}: TargetProps) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [query, setQuery] = useState(initialQuery);
  const [dialog, setDialog] = useState(initialDialog);
  const [draft, setDraft] = useState(filled ? filledDraft : emptyDraft);
  const [shareNew, setShareNew] = useState(initialShareNew);
  return (
    <PoNativeProvider>
      <ScrollView style={{ width: 393, height: 852 }} contentContainerStyle={{ padding: 16 }}>
        <VaultSettingsView
          protection={protection === 'loading' ? undefined : protection}
          account={account}
          entries={entries === 'loading' ? undefined : entries}
          error={error}
          query={query}
          dialog={dialog}
          draft={draft}
          shareNew={shareNew}
          draftError={draftError}
          openMenu={openMenu}
          onQueryChange={setQuery}
          onAdd={() => {
            setDraft(emptyDraft);
            setDialog({ kind: 'add' });
          }}
          onReplace={(entry) => {
            setDraft({ namespace: entry.namespace, key: entry.key, value: '' });
            setDialog({ kind: 'replace', entry });
          }}
          onRemove={(entry) => setDialog({ kind: 'remove', entry })}
          onMove={(entry) => setDialog({ kind: 'move', entry })}
          onShareNewChange={setShareNew}
          onDraftChange={(field, value) => setDraft((current) => ({ ...current, [field]: value }))}
          onSubmit={() => setDialog(undefined)}
          onCancel={() => setDialog(undefined)}
          onRetry={() => undefined}
        />
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = { title: 'Vault/Settings (native)', component: Target, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Dark = { render: () => <Target /> };
export const FileKey = { render: () => <Target protection="file" /> };
export const Loading = { render: () => <Target protection="loading" entries="loading" /> };
export const Empty = { render: () => <Target entries={[]} /> };
export const Unavailable = { render: () => <Target protection="loading" error={fixtureErrors.unavailable} /> };
export const MenuOpen = { render: () => <Target openMenu="mcp.github/oauth" /> };
export const AddSecret = { render: () => <Target dialog={{ kind: 'add' }} filled /> };
export const AddSecretInvalid = {
  render: () => (
    <Target dialog={{ kind: 'add' }} filled draftError={{ field: 'namespace', message: fixtureErrors.namespace }} />
  ),
};
export const ReplaceConflict = {
  render: () => (
    <Target
      dialog={{ kind: 'replace', entry: fixtureEntries[0]! }}
      filled
      draftError={{ field: 'form', message: fixtureErrors.conflict }}
    />
  ),
};
export const ConfirmRemove = { render: () => <Target dialog={{ kind: 'remove', entry: fixtureEntries[2]! }} /> };
export const SignedIn = { render: () => <Target account entries={fixtureSignedInEntries} /> };
export const AddShared = {
  render: () => <Target account entries={fixtureSignedInEntries} dialog={{ kind: 'add' }} filled shareNew />,
};
export const ConfirmShare = {
  render: () => (
    <Target account entries={fixtureSignedInEntries} dialog={{ kind: 'move', entry: fixtureSignedInEntries[0]! }} />
  ),
};
export const Cloud = { render: () => <Target protection="account" account entries={fixtureCloudEntries} /> };
