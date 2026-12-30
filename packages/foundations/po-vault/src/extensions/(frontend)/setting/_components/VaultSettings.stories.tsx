import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import { SettingsDescription, SettingsNote, SettingsTitle } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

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
  mockupNotice,
} from './vaultSettings.fixture';
import { VaultSettingsView } from './VaultSettingsView';

interface TargetProps {
  dark?: boolean;
  protection?: VaultProtection | 'loading';
  account?: boolean;
  entries?: VaultSettingsEntry[] | 'loading';
  error?: string;
  query?: string;
  dialog?: VaultDialog;
  filled?: boolean;
  draftError?: VaultSettingsViewProps['draftError'];
  busy?: boolean;
  openMenu?: string;
  shareNew?: boolean;
}

function Target({
  dark = true,
  protection = 'keyring',
  account = false,
  entries = fixtureEntries,
  error,
  query: initialQuery = '',
  dialog: initialDialog,
  filled = false,
  draftError,
  busy,
  openMenu,
  shareNew: initialShareNew = false,
}: TargetProps) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const [query, setQuery] = useState(initialQuery);
  const [dialog, setDialog] = useState(initialDialog);
  const [draft, setDraft] = useState(filled ? filledDraft : emptyDraft);
  const [shareNew, setShareNew] = useState(initialShareNew);
  const [notice, setNotice] = useState('');
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6 [&>*]:max-w-[880px]">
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
        busy={busy}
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
        onSubmit={() => {
          const outcome = dialog?.kind === 'remove' ? 'removed' : dialog?.kind === 'move' ? 'moved' : 'saved';
          setNotice(`Mockup: the secret would be ${outcome}. Nothing changed.`);
          setDialog(undefined);
        }}
        onCancel={() => setDialog(undefined)}
        onRetry={() => setNotice('Mockup: the vault would be asked again.')}
      >
        <SettingsTitle>Vault</SettingsTitle>
        <SettingsDescription>
          Sign-ins, tokens and API keys Po keeps for you, encrypted{' '}
          {protection === 'account' ? 'in your Po account' : 'on this computer'}. Every workspace and session uses the
          same vault.
        </SettingsDescription>
        <SettingsNote role="status">
          {mockupNotice} {notice}
        </SettingsNote>
      </VaultSettingsView>
    </div>
  );
}

const meta = { title: 'Vault/Settings', component: Target, tags: ['style-system', 'mockup', 'web'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target dark={false} /> };
export const FileKey = { render: () => <Target protection="file" /> };
export const NotOpened = { render: () => <Target protection="closed" entries={[]} /> };
export const Loading = { render: () => <Target protection="loading" entries="loading" /> };
export const Empty = { render: () => <Target entries={[]} /> };
export const Unavailable = { render: () => <Target protection="loading" error={fixtureErrors.unavailable} /> };
export const Search = { render: () => <Target query="mcp" /> };
export const NoMatch = { render: () => <Target query="stripe" /> };
export const MenuOpen = { render: () => <Target openMenu="mcp.github/oauth" /> };
export const AddSecret = { render: () => <Target dialog={{ kind: 'add' }} filled /> };
export const AddSecretInvalid = {
  render: () => (
    <Target dialog={{ kind: 'add' }} filled draftError={{ field: 'namespace', message: fixtureErrors.namespace }} />
  ),
};
export const ReplaceValue = { render: () => <Target dialog={{ kind: 'replace', entry: fixtureEntries[0]! }} /> };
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
export const SignedInMenu = {
  render: () => <Target account entries={fixtureSignedInEntries} openMenu="agiflow/global" />,
};
export const AddShared = {
  render: () => <Target account entries={fixtureSignedInEntries} dialog={{ kind: 'add' }} filled shareNew />,
};
export const ConfirmShare = {
  render: () => (
    <Target account entries={fixtureSignedInEntries} dialog={{ kind: 'move', entry: fixtureSignedInEntries[0]! }} />
  ),
};
export const ConfirmKeepLocal = {
  render: () => (
    <Target account entries={fixtureSignedInEntries} dialog={{ kind: 'move', entry: fixtureSignedInEntries[3]! }} />
  ),
};
export const Cloud = { render: () => <Target protection="account" account entries={fixtureCloudEntries} /> };
