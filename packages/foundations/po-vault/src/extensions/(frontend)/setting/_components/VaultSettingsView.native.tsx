import { useT, useLocale } from '@agimon-ai/po-core/native';
import {
  Button,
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
  fontOf,
  Input,
  KebabIcon,
  ListRow,
  LockIcon,
  Panel,
  SectionLabel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  ShieldIcon,
  StatusBadge,
  Switch,
  TrashIcon,
} from '@agimon-ai/po-native-components';
import { Fragment } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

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

const shieldInk = {
  keyring: 'green',
  file: 'yellow',
  loading: 'dim',
  closed: 'dim',
  account: 'green',
  unavailable: 'red',
} as const;
const badgeTone = {
  keyring: 'ok',
  file: 'running',
  loading: 'neutral',
  closed: 'neutral',
  account: 'ok',
  unavailable: 'error',
} as const;

/** The host owns the heading and scroll. Row menus open the shared native action sheet. */
export function VaultSettingsView(props: VaultSettingsViewProps & { sharedSearch?: boolean }) {
  const t = useT();
  const { protection, entries, error, query, busy } = props;
  const state = error ? 'unavailable' : (protection ?? 'loading');
  const copy = protectionCopy(t)[state];
  const ready = entries !== undefined && !error;
  const visible = entries?.filter((entry) => matchesQuery(entry, query)) ?? [];
  // A signed-in computer splits its secrets by where they live; the cloud keeps them all in the account.
  const sharing = props.account === true && protection !== 'account';
  return (
    <View style={styles.page}>
      {props.notice ? (
        <Text accessibilityRole="alert" style={styles.dim}>
          {props.notice}
        </Text>
      ) : null}
      <View style={styles.section}>
        {props.accountOffline && !error ? (
          <>
            <Text accessibilityRole="alert" style={styles.title}>
              {t('vault.ui.accountOffline', 'Can’t reach account Vault')}
            </Text>
            <Text style={styles.dim}>
              {t('vault.ui.accountOfflineDetail', 'Source unknown. No fallback applied. Reconnect to check again.')}
            </Text>
            <Button size="lg" variant="primary" onPress={props.onRetry}>
              {t('vault.ui.tryAgain', 'Try again')}
            </Button>
          </>
        ) : (
          <>
            <View style={styles.sectionHeader}>
              <SectionLabel>{t('vault.ui.savedSecrets', 'Saved secrets')}</SectionLabel>
              {ready && entries.length ? <Text style={styles.dim}>{savedCount(entries, t)}</Text> : null}
            </View>
            <Text style={styles.dim}>{vaultNotes(t).values}</Text>
            <Button
              variant="primary"
              size="lg"
              disabled={!ready || busy || props.canManage === false}
              onPress={props.onAdd}
            >
              {t('vault.ui.addSecret', 'Add secret')}
            </Button>
          </>
        )}
        {error ? (
          <View style={styles.notice}>
            <Text accessibilityRole="alert" style={styles.error}>
              {error}
            </Text>
            <Button variant="ghost" onPress={props.onRetry}>
              {t('vault.ui.tryAgain', 'Try again')}
            </Button>
          </View>
        ) : entries === undefined ? (
          <Text accessibilityLiveRegion="polite" style={styles.dim}>
            {t('vault.ui.loadingSavedSecrets', 'Loading saved secrets')}
          </Text>
        ) : entries.length === 0 ? (
          props.accountOffline ? null : (
            <EmptyState
              title={t('vault.ui.noSecretsSavedYet', 'No secrets saved yet')}
              description={t(
                'vault.ui.emptyDescription',
                'Po saves one when you sign in to a provider or a plugin asks for a key.',
              )}
            />
          )
        ) : (
          <>
            {!props.sharedSearch && (
              <Input
                accessibilityLabel={t('vault.ui.searchSavedSecrets', 'Search saved secrets')}
                placeholder={t('vault.ui.searchByName', 'Search by name')}
                autoCapitalize="none"
                autoCorrect={false}
                value={query}
                onChangeText={props.onQueryChange}
              />
            )}
            {visible.length === 0 ? (
              <Text accessibilityLiveRegion="polite" style={styles.dim}>
                {t('vault.ui.noMatch', 'No saved secret matches \u201c{query}\u201d.', { query: query.trim() })}
              </Text>
            ) : sharing ? (
              (['device', 'shared'] as const).map((side) => {
                const rows = visible.filter((entry) => entry.shared === (side === 'shared'));
                if (query.trim() && !rows.length) return null;
                return (
                  <View key={side} style={styles.group}>
                    <SectionLabel>{sectionCopy(t)[side].title}</SectionLabel>
                    {rows.length ? (
                      <EntryRows {...props} entries={rows} sharing />
                    ) : (
                      <Text style={styles.dim}>{sectionCopy(t)[side].empty}</Text>
                    )}
                  </View>
                );
              })
            ) : (
              <EntryRows {...props} entries={visible} sharing={false} />
            )}
          </>
        )}
      </View>

      <View style={styles.section}>
        <SectionLabel>{t('vault.ui.protection', 'Protection')}</SectionLabel>
        <Panel style={styles.protection}>
          <ShieldIcon size={20} color={shieldInk[state]} />
          <View style={styles.text}>
            <Text style={styles.title}>{copy.title}</Text>
            <Text style={styles.dim}>{copy.detail}</Text>
          </View>
          <StatusBadge tone={badgeTone[state]}>{copy.badge}</StatusBadge>
        </Panel>
      </View>

      <VaultSheets {...props} />
    </View>
  );
}

function EntryRows({
  entries,
  sharing,
  busy,
  openMenu,
  canManage,
  onUndo,
  cloud,
  environmentLabel,
  onReplace,
  onRemove,
  onMove,
}: VaultSettingsViewProps & { entries: VaultSettingsEntry[]; sharing: boolean }) {
  const t = useT();
  const locale = useLocale();
  return (
    <Panel>
      {entries.map((entry, index) => {
        const id = entryId(entry);
        return (
          <Fragment key={`${entry.shared}:${id}`}>
            {index ? <View style={styles.separator} /> : null}
            <ListRow
              leading={<LockIcon size={18} color="dim" />}
              title={
                <Text numberOfLines={1} style={styles.entry}>
                  {entry.namespace}
                  <Text style={styles.entryKey}> / {entry.key}</Text>
                </Text>
              }
              description={rowDetail(entry, t, locale, environmentLabel)}
              trailing={
                canManage === false ? null : entry.pendingRemoval ? (
                  !cloud &&
                  entry.holder === 'device' &&
                  !entry.shared &&
                  onUndo &&
                  entry.pendingRemoval.undoUntil > Date.now() ? (
                    <Button disabled={busy} onPress={() => onUndo(entry)}>
                      {t('vault.ui.undo', 'Undo')}
                    </Button>
                  ) : null
                ) : entry.inherited ? (
                  <Button disabled={busy} onPress={() => onReplace(entry)}>
                    {t('vault.ui.override', 'Override in {environment}', { environment: environmentLabel ?? '' })}
                  </Button>
                ) : (
                  <DropdownMenu defaultOpen={openMenu === id}>
                    <DropdownMenuTrigger
                      variant="ghost"
                      size="icon-md"
                      disabled={busy}
                      accessibilityLabel={t('vault.ui.actionsFor', 'Actions for {name}', { name: id })}
                    >
                      <KebabIcon size={18} color="dim" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuItem onSelect={() => onReplace(entry)}>
                        <Text style={styles.option}>{t('vault.ui.replaceValue', 'Replace value')}</Text>
                      </DropdownMenuItem>
                      {sharing ? (
                        <DropdownMenuItem onSelect={() => onMove(entry)}>
                          <Text style={styles.option}>{moveCopy(entry, t).menu}</Text>
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => onRemove(entry)}>
                        <TrashIcon size={16} color="red" />
                        <Text style={styles.destructive}>
                          {entry.afterReset
                            ? t('vault.ui.reset', 'Reset override')
                            : t('vault.ui.removeSecret', 'Remove secret')}
                        </Text>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )
              }
            />
          </Fragment>
        );
      })}
    </Panel>
  );
}

function VaultSheets({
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
  const sharing = account === true && protection !== 'account';
  const savesToAccount = protection === 'account' || (sharing && shareNew);
  const field = (name: VaultDraftField, label: string, hint?: string) => {
    const message = draftError?.field === name ? draftError.message : undefined;
    const shared = {
      accessibilityLabel: label,
      autoCapitalize: 'none' as const,
      autoCorrect: false,
      value: draft[name],
      disabled: busy,
      invalid: message !== undefined,
      onChangeText: (value: string) => onDraftChange(name, value),
      style: styles.mono,
    };
    return (
      <View style={styles.field}>
        <Text style={styles.label}>{label}</Text>
        {name === 'value' ? <Input secureTextEntry {...shared} /> : <Input {...shared} />}
        {message ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {message}
          </Text>
        ) : hint ? (
          <Text style={styles.dim}>{hint}</Text>
        ) : null}
      </View>
    );
  };
  const formError =
    draftError?.field === 'form' ? (
      <Text accessibilityRole="alert" style={styles.error}>
        {draftError.message}
      </Text>
    ) : null;
  const editing = dialog?.kind === 'add' || dialog?.kind === 'replace' ? dialog : undefined;
  const removing = dialog?.kind === 'remove' ? dialog : undefined;
  const moving = dialog?.kind === 'move' ? dialog : undefined;

  return (
    <>
      <Sheet open={editing !== undefined} onOpenChange={(open) => (open ? undefined : onCancel())}>
        <SheetContent
          keep
          footer={
            <SheetFooter>
              <Button onPress={onCancel}>{t('vault.ui.cancel', 'Cancel')}</Button>
              <Button variant="primary" disabled={busy || canManage === false || !draft.value} onPress={onSubmit}>
                {busy
                  ? t('vault.ui.saving', 'Saving')
                  : editing?.kind === 'add'
                    ? t('vault.ui.saveSecret', 'Save secret')
                    : t('vault.ui.replaceValue', 'Replace value')}
              </Button>
            </SheetFooter>
          }
        >
          <SheetHeader>
            <SheetTitle>
              {editing?.kind === 'replace'
                ? t('vault.ui.replaceNamed', 'Replace {name}', { name: entryId(editing.entry) })
                : t('vault.ui.addASecret', 'Add a secret')}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            <SheetDescription>
              {editing?.kind === 'replace' && editing.entry.inherited
                ? overrideHint(environmentLabel ?? '', t)
                : (editing?.kind === 'replace' ? editing.entry.shared : savesToAccount)
                  ? vaultNotes(t).addShared
                  : vaultNotes(t).add}
            </SheetDescription>
            {editing?.kind === 'add' ? (
              <>
                {field('namespace', t('vault.ui.namespace', 'Namespace'), vaultNotes(t).namespace)}
                {field('key', t('vault.ui.name', 'Name'))}
              </>
            ) : null}
            {field(
              'value',
              editing?.kind === 'add' ? t('vault.ui.value', 'Value') : t('vault.ui.newValue', 'New value'),
              vaultNotes(t).value,
            )}
            {editing?.kind === 'add' && sharing ? (
              <View style={styles.share}>
                <View style={styles.text}>
                  <Text style={styles.label}>{vaultNotes(t).share}</Text>
                  <Text style={styles.dim}>{vaultNotes(t).shareHint}</Text>
                </View>
                <Switch
                  value={shareNew}
                  disabled={busy}
                  accessibilityLabel={vaultNotes(t).share}
                  onValueChange={onShareNewChange}
                />
              </View>
            ) : null}
            {formError}
          </SheetBody>
        </SheetContent>
      </Sheet>

      <Dialog open={removing !== undefined} onOpenChange={(open) => (open ? undefined : onCancel())}>
        <DialogContent width="sm">
          <DialogHeader>
            <DialogTitle>
              {removing ? t('vault.ui.removeNamed', 'Remove {name}?', { name: entryId(removing.entry) }) : ''}
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>{removing ? removalHint(removing.entry, t) : ''}</DialogDescription>
            {formError}
          </DialogBody>
          <DialogFooter>
            <Button onPress={onCancel}>{t('vault.ui.keepSecret', 'Keep secret')}</Button>
            <Button variant="danger" disabled={busy || canManage === false} onPress={onSubmit}>
              {busy ? t('vault.ui.removing', 'Removing') : t('vault.ui.removeSecret', 'Remove secret')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={moving !== undefined} onOpenChange={(open) => (open ? undefined : onCancel())}>
        <DialogContent width="sm">
          <DialogHeader>
            <DialogTitle>{moving ? moveCopy(moving.entry, t).title : ''}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {moving ? `${entryId(moving.entry)}. ${moveCopy(moving.entry, t).detail}` : ''}
            </DialogDescription>
            {formError}
          </DialogBody>
          <DialogFooter>
            <Button onPress={onCancel}>{t('vault.ui.cancel', 'Cancel')}</Button>
            <Button variant="primary" disabled={busy || canManage === false} onPress={onSubmit}>
              {moving ? (busy ? moveCopy(moving.entry, t).busy : moveCopy(moving.entry, t).confirm) : ''}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: { gap: theme.spacing(6) },
  section: { gap: theme.spacing(3) },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  protection: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(3), padding: theme.spacing(3) },
  text: { flex: 1, gap: theme.spacing(1) },
  notice: { gap: theme.spacing(2) },
  field: { gap: theme.spacing(1.5) },
  group: { gap: theme.spacing(2) },
  share: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  separator: { height: 1, backgroundColor: theme.colors['border-soft'] },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  entry: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  entryKey: { fontWeight: '400', color: theme.colors.dim },
  mono: { fontFamily: fontOf(theme.fontFamily.mono) },
  option: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  destructive: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.red,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
}));
