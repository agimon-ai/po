import {
  Button,
  ChevronDownIcon,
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
  DropdownMenuTrigger,
  Input,
  LockIcon,
  PlusIcon,
  SearchIcon,
  SettingsCard,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  ShieldIcon,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useRef, useState } from 'react';

type Translate = (key: string, fallback: string) => string;
const english: Translate = (_, fallback) => fallback;

export interface VaultSecretRow {
  id: string;
  name: string;
  key: string;
  source: string;
  updated: string;
  inherited?: boolean;
  onOverride?: () => void;
  onReplace?: () => void;
  onRemove?: () => void;
  onMove?: () => void;
  moveLabel?: string;
  openMenu?: boolean;
}
export interface VaultSecretsProps {
  scope: string;
  query: string;
  onQueryChange: (query: string) => void;
  onAdd: () => void;
  onRetry: () => void;
  loading?: boolean;
  error?: string;
  busy?: boolean;
  canManage: boolean;
  total: number;
  rows: VaultSecretRow[];
  t?: Translate;
}

function SecretActions({ row, disabled, t }: { row: VaultSecretRow; disabled: boolean; t: Translate }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = useRef(false);
  function select(action?: () => void) {
    if (disabled || !action) return;
    // The menu item disappears. Restore to the persistent Manage button instead.
    selected.current = true;
    trigger.current?.focus();
    action();
  }
  if (row.inherited)
    return (
      <Button
        className="min-h-11 sm:min-w-24"
        variant="outline"
        disabled={disabled || !row.onOverride}
        onClick={(event) => {
          event.currentTarget.focus();
          row.onOverride?.();
        }}
      >
        {t('vault.explorer.override', 'Override')}
      </Button>
    );
  const manage = t('vault.cloud.manage', 'Manage');
  return (
    <DropdownMenu modal={false} open={row.openMenu || undefined}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          disabled={disabled}
          className="min-h-11 sm:min-w-24"
          variant="ghost"
          aria-label={manage + ' ' + row.name + ' ' + row.key}
        >
          {manage}
          <ChevronDownIcon className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (selected.current) event.preventDefault();
          selected.current = false;
        }}
      >
        <DropdownMenuItem disabled={disabled || !row.onReplace} onSelect={() => select(row.onReplace)}>
          {t('vault.explorer.replace', 'Replace')}
        </DropdownMenuItem>
        {row.onMove && (
          <DropdownMenuItem disabled={disabled} onSelect={() => select(row.onMove)}>
            {row.moveLabel ?? t('vault.explorer.move', 'Move')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          variant="destructive"
          disabled={disabled || !row.onRemove}
          onSelect={() => select(row.onRemove)}
        >
          {t('vault.explorer.remove', 'Remove')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function VaultSecrets({
  scope,
  query,
  onQueryChange,
  onAdd,
  onRetry,
  loading,
  error,
  busy,
  canManage,
  total,
  rows,
  t = english,
}: VaultSecretsProps) {
  const search = t('vault.explorer.search', 'Search secrets');
  return (
    <>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <SearchIcon aria-hidden className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-po-dim" />
          <Input
            type="search"
            className="min-h-11 w-full pl-9"
            aria-label={search}
            placeholder={search}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
          />
        </div>
        <Button
          variant="primary"
          className="min-h-11"
          disabled={busy || loading || !!error || !canManage}
          onClick={(event) => {
            event.currentTarget.focus();
            onAdd();
          }}
        >
          <PlusIcon className="size-4" />
          {t('vault.ui.addSecret', 'Add secret')}
        </Button>
      </div>
      <SettingsCard>
        {error ? (
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>{t('vault.ui.unavailable', 'Unavailable')}</SettingsRowTitle>
              <SettingsRowDescription className="wrap-anywhere" role="alert">
                {error}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button disabled={busy} onClick={onRetry}>
              {t('vault.ui.retry', 'Retry')}
            </Button>
          </SettingsRow>
        ) : loading ? (
          <SettingsRow role="status">{t('vault.ui.loadingSecrets', 'Loading secrets')}</SettingsRow>
        ) : !rows.length ? (
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle className="wrap-anywhere">
                {total
                  ? t('vault.explorer.noMatches', 'No matches')
                  : t('vault.explorer.empty', 'No secrets in') + ' ' + scope}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {total
                  ? t('vault.explorer.searchHint', 'Try a different service or key.')
                  : canManage
                    ? t('vault.explorer.emptyHint', 'Add a secret or sign in to a provider.')
                    : null}
              </SettingsRowDescription>
            </SettingsRowText>
            {!!total && <Button onClick={() => onQueryChange('')}>{t('vault.explorer.clear', 'Clear search')}</Button>}
          </SettingsRow>
        ) : (
          rows.map((row) => (
            <SettingsRow key={row.id}>
              <LockIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
              <SettingsRowText>
                <SettingsRowTitle className="wrap-anywhere">{row.name}</SettingsRowTitle>
                <SettingsRowDescription className="wrap-anywhere">
                  {row.key}
                  <span className="sm:hidden"> · {row.source}</span>
                </SettingsRowDescription>
              </SettingsRowText>
              <span className="hidden w-1/4 truncate text-sm sm:block" title={row.source}>
                {row.source}
              </span>
              <span className="hidden w-24 text-sm text-po-dim sm:block">{row.updated}</span>
              <SecretActions row={row} disabled={!!busy || !canManage} t={t} />
            </SettingsRow>
          ))
        )}
      </SettingsCard>
    </>
  );
}

export interface VaultProtectionCardProps {
  title: string;
  description: string;
  details: ReactNode;
  t?: Translate;
}
export function VaultProtectionCard({ title, description, details, t = english }: VaultProtectionCardProps) {
  const [expanded, expand] = useState(false);
  return (
    <SettingsCard>
      <SettingsRow>
        <ShieldIcon aria-hidden className="size-5 text-po-dim" />
        <SettingsRowText>
          <SettingsRowTitle>{title}</SettingsRowTitle>
          <SettingsRowDescription>{description}</SettingsRowDescription>
        </SettingsRowText>
        <Button variant="ghost" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {expanded ? t('vault.explorer.hide', 'Hide') : t('vault.explorer.details', 'Details')}
        </Button>
      </SettingsRow>
      {expanded && <SettingsRow>{details}</SettingsRow>}
    </SettingsCard>
  );
}

type Draft = { namespace: string; key: string; value: string };
export interface VaultSecretDialogProps {
  kind: 'add' | 'override' | 'replace' | 'remove' | 'move';
  title: string;
  description: ReactNode;
  confirm: string;
  busy?: boolean;
  canManage: boolean;
  draft: Draft;
  draftError?: { field: keyof Draft | 'form'; message: string };
  onDraftChange: (field: keyof Draft, value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  children?: ReactNode;
  t?: Translate;
  valueLabel?: string;
  readOnly?: boolean;
}

export function VaultSecretDialog({
  kind,
  title,
  description,
  confirm,
  busy,
  canManage,
  draft,
  draftError,
  onDraftChange,
  onCancel,
  onSubmit,
  children,
  t = english,
  valueLabel,
  readOnly,
}: VaultSecretDialogProps) {
  const opener = useRef<HTMLElement | null>(null);
  const password = useRef<HTMLInputElement>(null);
  const adding = kind === 'add';
  const writing = adding || kind === 'override' || kind === 'replace';
  const disabled =
    busy ||
    !canManage ||
    !!draftError ||
    (writing && !draft.value) ||
    (adding && (!draft.namespace.trim() || !draft.key.trim()));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <DialogContent
        onOpenAutoFocus={(event) => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          if (password.current && !readOnly) {
            event.preventDefault();
            password.current.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          // Saving an override replaces the action that opened this dialog.
          const trigger = opener.current;
          const target =
            trigger?.isConnected && trigger !== document.body && !trigger.matches(':disabled')
              ? trigger
              : document.querySelector<HTMLElement>('#vault-secrets-panel input[type="search"]');
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
        </DialogHeader>
        <DialogBody className="gap-4">
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              if (!disabled) onSubmit();
            }}
          >
            <DialogDescription className="wrap-anywhere">{description}</DialogDescription>
            {adding && (
              <>
                <label className="grid gap-2 text-sm">
                  {t('vault.explorer.service', 'Service')}
                  <Input
                    disabled={busy || !canManage}
                    aria-invalid={draftError?.field === 'namespace'}
                    value={draft.namespace}
                    onChange={(event) => onDraftChange('namespace', event.target.value)}
                  />
                </label>
                <label className="grid gap-2 text-sm">
                  {t('vault.explorer.key', 'Key')}
                  <Input
                    disabled={busy || !canManage}
                    aria-invalid={draftError?.field === 'key'}
                    value={draft.key}
                    onChange={(event) => onDraftChange('key', event.target.value)}
                  />
                </label>
              </>
            )}
            {writing && (
              <label className="grid gap-2 text-sm">
                {valueLabel ?? t('vault.ui.newSecret', 'New secret')}
                <Input
                  ref={password}
                  readOnly={readOnly}
                  disabled={busy || !canManage}
                  aria-invalid={draftError?.field === 'value'}
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  value={draft.value}
                  onChange={(event) => onDraftChange('value', event.target.value)}
                />
              </label>
            )}
            {children}
            {draftError && (
              <p role="alert" className="wrap-anywhere text-sm text-po-red">
                {draftError.message}
              </p>
            )}
            <DialogFooter className="flex-wrap">
              <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
                {t('vault.ui.cancel', 'Cancel')}
              </Button>
              <Button
                className="max-w-full h-auto min-h-8 whitespace-normal wrap-anywhere"
                type="submit"
                disabled={disabled}
                variant={kind === 'remove' ? 'danger-outline' : 'primary'}
              >
                {confirm}
              </Button>
            </DialogFooter>
          </form>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
