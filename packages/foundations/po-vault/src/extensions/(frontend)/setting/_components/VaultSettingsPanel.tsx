import { type SettingsPanelProps, useLocale, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  Label,
  SettingsNote,
  SettingsPage,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { VaultExplorerSection, VaultSettingsEntry, VaultSettingsViewProps } from '../../../../types/vaultSettings';
import {
  entryId,
  matchesQuery,
  moveCopy,
  protectionCopy,
  secretDialogCopy,
  vaultNotes,
} from '../_lib/vaultSettingsModel';
import { useVaultSettings } from './useVaultSettings';
import { VaultProtectionCard, VaultSecretDialog, VaultSecrets } from './VaultExplorerView';
import { VaultLayersPanel } from './VaultLayersPanel';

function PendingRemoval({ entry, state }: { entry: VaultSettingsEntry; state: VaultSettingsViewProps }) {
  const t = useT();
  const until = entry.pendingRemoval!.undoUntil;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (now >= until) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(1000, Math.max(0, until - Date.now())));
    return () => clearTimeout(timer);
  }, [now, until]);
  const seconds = Math.ceil((until - now) / 1000);
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="wrap-anywhere">
        {entryId(entry)} · {t('vault.ui.scheduled', 'Removal scheduled')}
      </span>
      {seconds > 0 && state.canManage && (
        <Button disabled={state.busy} onClick={() => state.onUndo?.(entry)}>
          {t('vault.ui.undo', 'Undo')} ({seconds})
        </Button>
      )}
    </div>
  );
}

function OwnerTabs({ cloud, busy, onOwnerChange }: Pick<VaultSettingsViewProps, 'cloud' | 'busy' | 'onOwnerChange'>) {
  const t = useT();
  if (!cloud) return null;
  return (
    <Tabs
      value={cloud.owner}
      onValueChange={(value) => {
        if (value === 'member' || value === 'org') onOwnerChange?.(value);
      }}
    >
      <TabsList aria-label={t('vault.cloud.scope', 'Secret scope')}>
        <TabsTrigger value="member" disabled={busy}>
          {t('vault.cloud.personal', 'Personal')}
        </TabsTrigger>
        <TabsTrigger value="org" disabled={busy}>
          {t('vault.cloud.org', 'Org')}
        </TabsTrigger>
      </TabsList>
      <SettingsNote>
        {cloud.owner === 'member'
          ? t(
              'vault.cloud.personalHelp',
              'Only your secrets in this org. Other members, including admins, cannot see them.',
            )
          : cloud.canManage
            ? t('vault.cloud.adminHelp', 'Shared with this org. As an admin, you can manage these secrets.')
            : t(
                'vault.cloud.memberHelp',
                'Shared with this org. You can use allowed secrets. Only admins can manage them.',
              )}
      </SettingsNote>
    </Tabs>
  );
}

export function VaultSettingsPanel(props: SettingsPanelProps) {
  const t = useT();
  const locale = useLocale();
  const [section, setSection] = useState<VaultExplorerSection>('secrets');
  const { slot, accounts, environmentView, changeSection, ...state } = useVaultSettings(props, t);
  const { entries, dialog, busy, query, environmentLabel: scope = 'Default', accountOffline } = state;
  const canManage = state.canManage === true;
  const error = state.notice ?? state.error;
  const sharing = !state.cloud && state.account === true && state.protection !== 'account';
  const protection =
    protectionCopy(t)[
      state.error || accountOffline ? 'unavailable' : !entries ? 'loading' : (state.protection ?? 'unavailable')
    ];
  const secrets = entries?.filter((entry) => !entry.pendingRemoval) ?? [];
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
  const explorer = {
    section,
    busy,
    ...(entries && !error && !accountOffline ? { secretCount: secrets.length } : {}),
    onSectionChange(next: VaultExplorerSection) {
      if (next !== section && changeSection()) setSection(next);
    },
  };
  const notes = vaultNotes(t);
  return (
    <SettingsPage>
      {props.renderSlot?.('vault.environment', { ...slot, explorer })}
      {(section === 'secrets' || environmentView === undefined) && (
        <div
          id="vault-secrets-panel"
          role={environmentView ? 'tabpanel' : undefined}
          aria-labelledby={environmentView ? 'vault-secrets-tab' : undefined}
          className="flex min-w-0 flex-col gap-4"
        >
          <OwnerTabs cloud={state.cloud} busy={busy} onOwnerChange={state.onOwnerChange} />
          {accountOffline && !error && (
            <div>
              <SettingsNote role="alert">
                {t('vault.ui.accountOffline', 'Can’t reach account Vault')}.{' '}
                {t('vault.ui.accountOfflineDetail', 'Source unknown. No fallback applied. Reconnect to check again.')}
              </SettingsNote>
              <Button disabled={busy} onClick={state.onRetry}>
                {t('vault.ui.tryAgain', 'Try again')}
              </Button>
            </div>
          )}
          {!error &&
            entries?.map(
              (entry) =>
                entry.pendingRemoval && <PendingRemoval key={entry.pendingRemoval.id} entry={entry} state={state} />,
            )}
          <VaultSecrets
            scope={scope}
            query={query}
            onQueryChange={state.onQueryChange}
            onAdd={state.onAdd}
            onRetry={state.onRetry}
            loading={!entries && !error}
            error={error}
            busy={busy}
            canManage={canManage}
            t={t}
            total={secrets.length}
            rows={secrets
              .filter((entry) => matchesQuery(entry, query))
              .map((entry) => ({
                id: JSON.stringify([entry.namespace, entry.key, entry.shared]),
                name: entry.namespace,
                key: entry.key,
                source:
                  (entry.inherited ? t('vault.ui.fromDefault', 'From Default') : scope) +
                  (sharing && entry.shared ? ' · ' + t('vault.ui.shared', 'Shared') : ''),
                updated: date.format(entry.updatedAt),
                inherited: entry.inherited,
                onOverride: () => state.onReplace(entry),
                onReplace: () => state.onReplace(entry),
                onRemove: () => state.onRemove(entry),
                ...(sharing ? { onMove: () => state.onMove(entry), moveLabel: moveCopy(entry, t).menu } : {}),
              }))}
          />
          {section === 'secrets' && entries && !state.cloud && (
            <VaultLayersPanel canManage={canManage} request={props.request} />
          )}
          {section === 'secrets' && accounts && props.renderSlot?.('vault.accounts', accounts)}
          {dialog && (
            <VaultSecretDialog
              {...secretDialogCopy(dialog, scope, state.protection === 'account' || (sharing && state.shareNew), t)}
              t={t}
              busy={busy}
              canManage={canManage}
              draft={state.draft}
              draftError={state.draftError}
              onDraftChange={state.onDraftChange}
              onCancel={state.onCancel}
              onSubmit={state.onSubmit}
            >
              {dialog.kind === 'add' && sharing && (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="vault-share"
                    checked={state.shareNew}
                    disabled={busy || !canManage}
                    aria-describedby="vault-share-hint"
                    onCheckedChange={(checked) => state.onShareNewChange(checked === true)}
                  />
                  <div>
                    <Label htmlFor="vault-share">{notes.share}</Label>
                    <p id="vault-share-hint" className="text-sm text-po-dim">
                      {notes.shareHint}
                    </p>
                  </div>
                </div>
              )}
            </VaultSecretDialog>
          )}
        </div>
      )}
      <VaultProtectionCard
        title={t('vault.ui.vaultProtection', 'Vault protection')}
        description={protection.title}
        details={<SettingsNote>{protection.detail}</SettingsNote>}
        t={t}
      />
    </SettingsPage>
  );
}
