import { useT, useLocale } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  KebabIcon,
  Label,
  LockIcon,
  LoadingState,
  Tabs,
  TabsList,
  TabsTrigger,
  PlusIcon,
  SearchIcon,
  SettingsCard,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  ShieldIcon,
  StatusBadge,
  TrashIcon,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useRef } from 'react';

import type { VaultDraftField, VaultSettingsEntry, VaultSettingsViewProps } from '../../../../types/vaultSettings';
import {
  rowDetail,
  removalHint,
  overrideHint,
  entryId,
  matchesQuery,
  moveCopy,
  protectionCopy,
  savedCount,
  sectionCopy,
  vaultNotes,
} from '../_lib/vaultSettingsModel';

/** The Vault settings page: where the key lives, then every saved secret by name. Values never render. */
const shieldInk = {
  keyring: 'size-4 text-po-green',
  file: 'size-4 text-po-yellow',
  loading: 'size-4 text-po-dim',
  closed: 'size-4 text-po-dim',
  account: 'size-4 text-po-green',
  unavailable: 'size-4 text-po-red',
} as const;
const badgeTone = {
  keyring: 'ok',
  file: 'running',
  loading: 'neutral',
  closed: 'neutral',
  account: 'ok',
  unavailable: 'error',
} as const;

export function VaultSettingsView(props: VaultSettingsViewProps & { children?: ReactNode; sharedSearch?: boolean }) {
  const t = useT();
  const { children, protection, entries, error, query, busy } = props;
  if (props.cloud) return <CloudVaultView {...props} />;
  const state = error ? 'unavailable' : (protection ?? 'loading');
  const copy = protectionCopy(t)[state];
  const ready = entries !== undefined && !error;
  const visible = entries?.filter((entry) => matchesQuery(entry, query)) ?? [];
  // A signed-in computer splits its secrets by where they live; the cloud keeps them all in the account.
  const sharing = props.account === true && protection !== 'account';
  return (
    <SettingsPage aria-busy={entries === undefined || busy}>
      {props.notice ? <SettingsNote role="alert">{props.notice}</SettingsNote> : null}
      {children ? <SettingsHeader>{children}</SettingsHeader> : null}

      <SettingsSection>
        {props.accountOffline && !error ? (
          <>
            <SettingsSectionHeader>
              <SettingsSectionTitle>{t('vault.ui.accountOffline', 'Can’t reach account Vault')}</SettingsSectionTitle>
              <SettingsSectionDescription>
                {t('vault.ui.accountOfflineDetail', 'Source unknown. No fallback applied. Reconnect to check again.')}
              </SettingsSectionDescription>
            </SettingsSectionHeader>
            <div>
              <Button variant="primary" onClick={props.onRetry}>
                {t('vault.ui.tryAgain', 'Try again')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <SettingsSectionHeader>
              <SettingsSectionTitle>{t('vault.ui.savedSecrets', 'Saved secrets')}</SettingsSectionTitle>
              <div className="flex items-center gap-3">
                {ready && entries.length ? <span className="text-sm text-po-dim">{savedCount(entries, t)}</span> : null}
                <Button variant="primary" disabled={!ready || busy || props.canManage === false} onClick={props.onAdd}>
                  <PlusIcon className="size-3.5" />
                  {t('vault.ui.addSecret', 'Add secret')}
                </Button>
              </div>
              <SettingsSectionDescription>{vaultNotes(t).values}</SettingsSectionDescription>
            </SettingsSectionHeader>
          </>
        )}
        {error ? (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm text-po-red">
              {error}
            </p>
            <Button variant="ghost" onClick={props.onRetry}>
              {t('vault.ui.tryAgain', 'Try again')}
            </Button>
          </div>
        ) : entries === undefined ? (
          <p role="status" className="text-sm text-po-dim">
            {t('vault.ui.loadingSavedSecretsProgress', 'Loading saved secrets…')}
          </p>
        ) : entries.length === 0 ? (
          props.accountOffline ? null : (
            <EmptyState
              title={t('vault.ui.noSecretsSavedYet', 'No secrets saved yet')}
              description={t(
                'vault.ui.emptyDescription',
                'Po saves one when you sign in to a provider or a plugin asks for a key.',
              )}
              className="py-12"
            />
          )
        ) : (
          <>
            {!props.sharedSearch && (
              <div className="relative">
                <SearchIcon
                  aria-hidden
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-po-dim"
                />
                <Input
                  type="search"
                  aria-label={t('vault.ui.searchSavedSecrets', 'Search saved secrets')}
                  placeholder={t('vault.ui.searchByName', 'Search by name')}
                  className="w-full pl-9"
                  value={query}
                  onChange={(event) => props.onQueryChange(event.target.value)}
                />
              </div>
            )}
            {visible.length === 0 ? (
              <SettingsNote role="status">
                {t('vault.ui.noMatch', 'No saved secret matches \u201c{query}\u201d.', { query: query.trim() })}
              </SettingsNote>
            ) : sharing ? (
              (['device', 'shared'] as const).map((side) => {
                const rows = visible.filter((entry) => entry.shared === (side === 'shared'));
                if (query.trim() && !rows.length) return null;
                return (
                  <div key={side} className="flex flex-col gap-2">
                    <h3 className="text-sm font-medium text-po-dim">{sectionCopy(t)[side].title}</h3>
                    {rows.length ? (
                      <EntryRows {...props} label={sectionCopy(t)[side].title} entries={rows} sharing />
                    ) : (
                      <SettingsNote>{sectionCopy(t)[side].empty}</SettingsNote>
                    )}
                  </div>
                );
              })
            ) : (
              <EntryRows
                {...props}
                label={t('vault.ui.savedSecrets', 'Saved secrets')}
                entries={visible}
                sharing={false}
              />
            )}
          </>
        )}
      </SettingsSection>

      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('vault.ui.protection', 'Protection')}</SettingsSectionTitle>
        </SettingsSectionHeader>
        <SettingsCard>
          <SettingsRow>
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-po-deep">
              <ShieldIcon aria-hidden className={shieldInk[state]} />
            </span>
            <SettingsRowText>
              <SettingsRowTitle>{copy.title}</SettingsRowTitle>
              <SettingsRowDescription>{copy.detail}</SettingsRowDescription>
            </SettingsRowText>
            <StatusBadge tone={badgeTone[state]}>{copy.badge}</StatusBadge>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <VaultDialogs {...props} />
    </SettingsPage>
  );
}

function CloudVaultView(props: VaultSettingsViewProps & { children?: ReactNode; sharedSearch?: boolean }) {
  const t = useT();
  const { cloud, entries, error, busy } = props;
  const org = cloud?.owner === 'org';
  const manageable = cloud?.canManage === true && props.canManage !== false;
  return (
    <SettingsPage aria-busy={entries === undefined || busy}>
      {props.notice ? <SettingsNote role="alert">{props.notice}</SettingsNote> : null}
      {props.children ? <SettingsHeader>{props.children}</SettingsHeader> : null}
      <Tabs
        value={org ? 'org' : 'member'}
        onValueChange={(value) => props.onOwnerChange?.(value as 'member' | 'org')}
        className="flex flex-col gap-5"
      >
        <TabsList aria-label={t('vault.cloud.scope', 'Secret scope')}>
          <TabsTrigger value="member" disabled={busy}>
            {t('vault.cloud.personal', 'Personal')}
          </TabsTrigger>
          <TabsTrigger value="org" disabled={busy}>
            {t('vault.cloud.org', 'Org')}
          </TabsTrigger>
        </TabsList>
        <div
          className="space-y-4"
          role="tabpanel"
          aria-label={org ? t('vault.cloud.org', 'Org') : t('vault.cloud.personal', 'Personal')}
        >
          <SettingsNote>
            {org
              ? manageable
                ? t('vault.cloud.adminHelp', 'Shared with this org. As an admin, you can manage these secrets.')
                : t(
                    'vault.cloud.memberHelp',
                    'Shared with this org. You can use allowed secrets. Only admins can manage them.',
                  )
              : t(
                  'vault.cloud.personalHelp',
                  'Only your secrets in this org. Other members, including admins, cannot see them.',
                )}
          </SettingsNote>
          {error ? (
            <EmptyState
              tone="error"
              title={t('vault.cloud.loadFailed', "Couldn't load secrets")}
              description={t('vault.cloud.retryHelp', 'Your secrets have not changed. Try loading them again.')}
              action={{ label: t('vault.cloud.tryAgain', 'Try again'), onAction: props.onRetry }}
            />
          ) : entries === undefined ? (
            <LoadingState label={t('vault.cloud.loading', 'Loading secrets')} />
          ) : entries.length === 0 ? (
            <EmptyState
              icon={<LockIcon />}
              title={t('vault.cloud.empty', 'No secrets yet')}
              description={
                manageable
                  ? t('vault.cloud.emptyManage', 'Add a secret for Po to use through an allowed credential reference.')
                  : t('vault.cloud.emptyMember', 'An org admin can add secrets for members to use.')
              }
              action={manageable ? { label: t('vault.cloud.add', 'Add secret'), onAction: props.onAdd } : undefined}
            />
          ) : (
            <div className="flex flex-col gap-4">
              {manageable ? (
                <div>
                  <Button variant="primary" disabled={busy} onClick={props.onAdd}>
                    {t('vault.cloud.add', 'Add secret')}
                  </Button>
                </div>
              ) : null}
              {!props.sharedSearch && (
                <Input
                  type="search"
                  aria-label={t('vault.ui.searchSavedSecrets', 'Search saved secrets')}
                  placeholder={t('vault.ui.searchByName', 'Search by name')}
                  value={props.query}
                  onChange={(event) => props.onQueryChange(event.target.value)}
                />
              )}
              <EntryRows
                {...props}
                entries={entries.filter((entry) => matchesQuery(entry, props.query))}
                label={t('vault.cloud.title', 'Vault')}
                sharing={false}
              />
            </div>
          )}
        </div>
      </Tabs>
      <VaultDialogs {...props} />
    </SettingsPage>
  );
}

function EntryRows({
  entries,
  label,
  sharing,
  busy,
  openMenu,
  canManage,
  onUndo,
  environmentLabel,
  onReplace,
  onRemove,
  onMove,
  cloud,
}: VaultSettingsViewProps & { entries: VaultSettingsEntry[]; label: string; sharing: boolean }) {
  const t = useT();
  const locale = useLocale();
  return (
    <SettingsCard asChild>
      <ul aria-label={label}>
        {entries.map((entry) => {
          const id = entryId(entry);
          return (
            <SettingsRow asChild key={`${entry.shared}:${id}`}>
              <li className="flex-wrap" data-testid={`vault-entry-${id}`}>
                {cloud ? (
                  <LockIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
                ) : (
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-po-deep">
                    <LockIcon aria-hidden className="size-4 text-po-dim" />
                  </span>
                )}
                <SettingsRowText>
                  <SettingsRowTitle className={cloud ? 'truncate' : 'truncate font-mono first-letter:normal-case'}>
                    {cloud ? (
                      entry.key
                    ) : (
                      <>
                        {entry.namespace}
                        <span className="text-po-dim"> / {entry.key}</span>
                      </>
                    )}
                  </SettingsRowTitle>
                  <SettingsRowDescription>
                    {cloud && !entry.sourceId ? entry.namespace : rowDetail(entry, t, locale, environmentLabel)}
                  </SettingsRowDescription>
                </SettingsRowText>
                {canManage === false ? null : entry.pendingRemoval ? (
                  !cloud &&
                  entry.holder === 'device' &&
                  !entry.shared &&
                  onUndo &&
                  entry.pendingRemoval.undoUntil > Date.now() ? (
                    <Button disabled={busy} onClick={() => onUndo(entry)}>
                      {t('vault.ui.undo', 'Undo')}
                    </Button>
                  ) : null
                ) : entry.inherited ? (
                  <Button disabled={busy} onClick={() => onReplace(entry)}>
                    {t('vault.ui.override', 'Override in {environment}', { environment: environmentLabel ?? '' })}
                  </Button>
                ) : !cloud || cloud.canManage ? (
                  <DropdownMenu modal={false} defaultOpen={openMenu === id}>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant={cloud ? 'outline' : 'ghost'}
                        size={cloud ? undefined : 'icon-md'}
                        aria-label={t('vault.ui.actionsFor', 'Actions for {name}', { name: id })}
                        disabled={busy}
                      >
                        {cloud ? t('vault.cloud.manage', 'Manage') : <KebabIcon className="size-4" />}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => onReplace(entry)}>
                        {t('vault.ui.replaceValue', 'Replace value')}
                      </DropdownMenuItem>
                      {sharing ? (
                        <DropdownMenuItem onSelect={() => onMove(entry)}>{moveCopy(entry, t).menu}</DropdownMenuItem>
                      ) : null}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => onRemove(entry)}>
                        <TrashIcon className="size-3.5" />
                        {entry.afterReset
                          ? t('vault.ui.reset', 'Reset override')
                          : t('vault.ui.removeSecret', 'Remove secret')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </li>
            </SettingsRow>
          );
        })}
      </ul>
    </SettingsCard>
  );
}

function VaultDialogs({
  dialog,
  draft,
  draftError,
  environmentLabel,
  canManage,
  busy,
  protection,
  account,
  shareNew,
  onDraftChange,
  onShareNewChange,
  onSubmit,
  onCancel,
}: VaultSettingsViewProps) {
  const t = useT();
  const opener = useRef<HTMLElement | null>(null);
  const sharing = account === true && protection !== 'account';
  const savesToAccount = protection === 'account' || (sharing && shareNew);
  const fieldError = (field: VaultDraftField) => (draftError?.field === field ? draftError.message : undefined);
  const field = (name: VaultDraftField, label: string, hint?: string) => {
    const message = fieldError(name);
    const describedBy = message ? `vault-${name}-error` : hint ? `vault-${name}-hint` : undefined;
    const control =
      name === 'value' ? (
        <Input
          type="password"
          id={`vault-${name}`}

          className="font-mono"
          autoComplete="new-password"
          spellCheck={false}
          value={draft.value}
          disabled={busy}
          aria-invalid={message ? true : undefined}
          aria-describedby={describedBy}
          onChange={(event) => onDraftChange(name, event.target.value)}
        />
      ) : (
        <Input
          id={`vault-${name}`}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
          value={draft[name]}
          disabled={busy}
          aria-invalid={message ? true : undefined}
          aria-describedby={describedBy}
          onChange={(event) => onDraftChange(name, event.target.value)}
        />
      );
    return (
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`vault-${name}`}>{label}</Label>
        {control}
        {message ? (
          <p id={`vault-${name}-error`} role="alert" className="text-sm text-po-red">
            {message}
          </p>
        ) : hint ? (
          <p id={`vault-${name}-hint`} className="text-sm text-po-dim">
            {hint}
          </p>
        ) : null}
      </div>
    );
  };

  const formError =
    draftError?.field === 'form' ? (
      <p role="alert" className="text-sm text-po-red">
        {draftError.message}
      </p>
    ) : null;

  return (
    <Dialog open={dialog !== undefined} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent
        onOpenAutoFocus={() => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          const target = opener.current;
          opener.current = null;
          if (target?.isConnected && target !== document.body) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        {dialog?.kind === 'remove' ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('vault.ui.removeNamed', 'Remove {name}?', { name: entryId(dialog.entry) })}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>{removalHint(dialog.entry, t)}</DialogDescription>
              {formError}
              <DialogFooter>
                <Button onClick={onCancel}>{t('vault.ui.keepSecret', 'Keep secret')}</Button>
                <Button variant="danger-outline" disabled={busy || canManage === false} onClick={onSubmit}>
                  {busy ? t('vault.ui.removingProgress', 'Removing…') : t('vault.ui.removeSecret', 'Remove secret')}
                </Button>
              </DialogFooter>
            </DialogBody>
          </>
        ) : dialog?.kind === 'move' ? (
          <>
            <DialogHeader>
              <DialogTitle>{moveCopy(dialog.entry, t).title}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                <span className="font-mono">{entryId(dialog.entry)}</span>. {moveCopy(dialog.entry, t).detail}
              </DialogDescription>
              {formError}
              <DialogFooter>
                <Button onClick={onCancel}>{t('vault.ui.cancel', 'Cancel')}</Button>
                <Button variant="primary" disabled={busy || canManage === false} onClick={onSubmit}>
                  {busy ? moveCopy(dialog.entry, t).busy : moveCopy(dialog.entry, t).confirm}
                </Button>
              </DialogFooter>
            </DialogBody>
          </>
        ) : dialog ? (
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {dialog.kind === 'add' ? (
                  t('vault.ui.addASecret', 'Add a secret')
                ) : (
                  <>{t('vault.ui.replaceNamed', 'Replace {name}', { name: entryId(dialog.entry) })}</>
                )}
              </DialogTitle>
            </DialogHeader>
            <DialogBody className="gap-4">
              <DialogDescription>
                {dialog.kind === 'replace' && dialog.entry.inherited
                  ? overrideHint(environmentLabel ?? '', t)
                  : dialog.kind === 'replace'
                    ? dialog.entry.shared
                      ? vaultNotes(t).addShared
                      : vaultNotes(t).add
                    : savesToAccount
                      ? vaultNotes(t).addShared
                      : vaultNotes(t).add}
              </DialogDescription>
              {dialog.kind === 'add' ? (
                <>
                  {field('namespace', t('vault.ui.namespace', 'Namespace'), vaultNotes(t).namespace)}
                  {field('key', t('vault.ui.name', 'Name'))}
                </>
              ) : null}
              {field(
                'value',
                dialog.kind === 'add' ? t('vault.ui.value', 'Value') : t('vault.ui.newValue', 'New value'),
                vaultNotes(t).value,
              )}
              {dialog.kind === 'add' && sharing ? (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="vault-share"
                    className="mt-0.5"
                    checked={shareNew}
                    disabled={busy}
                    aria-describedby="vault-share-hint"
                    onCheckedChange={(checked) => onShareNewChange(checked === true)}
                  />
                  <div className="flex flex-col gap-0.5">
                    <Label htmlFor="vault-share">{vaultNotes(t).share}</Label>
                    <p id="vault-share-hint" className="text-sm text-po-dim">
                      {vaultNotes(t).shareHint}
                    </p>
                  </div>
                </div>
              ) : null}
              {formError}
              <DialogFooter>
                <Button type="button" onClick={onCancel}>
                  {t('vault.ui.cancel', 'Cancel')}
                </Button>
                <Button type="submit" variant="primary" disabled={busy || canManage === false || !draft.value}>
                  {busy
                    ? t('vault.ui.savingProgress', 'Saving…')
                    : dialog.kind === 'add'
                      ? t('vault.ui.saveSecret', 'Save secret')
                      : t('vault.ui.replaceValue', 'Replace value')}
                </Button>
              </DialogFooter>
            </DialogBody>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
