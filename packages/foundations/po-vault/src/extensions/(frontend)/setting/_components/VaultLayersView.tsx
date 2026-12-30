import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';

import type { VaultLayerView } from '../../../../types/vaultSettings';

export type VaultLayerOwnerId = VaultLayerView['owner'];

export interface VaultLayerChoice {
  id: string;
  label: string;
}

export interface VaultLayerRow {
  key: string;
  /** Where the value comes from, already worded: "Set in this layer", "Inherited from Host · Default". */
  source: string;
  own: boolean;
  masked: boolean;
  revision: number;
}

export interface VaultLayersViewProps {
  owners: { id: VaultLayerOwnerId; label: string; hint: string; disabled?: boolean }[];
  /** The second level an owner needs, if any (which profile, which workspace). */
  targets: Partial<Record<VaultLayerOwnerId, { label: string; choices: VaultLayerChoice[]; empty: string }>>;
  environments: VaultLayerChoice[];
  owner?: VaultLayerOwnerId;
  target?: string;
  environment?: string;
  path: string;
  rows?: VaultLayerRow[];
  loading?: boolean;
  error?: string;
  notice?: string;
  offline?: boolean;
  busy?: boolean;
  canManage: boolean;
  /** The caller's platform translator, so the view stays bundle-neutral. */
  t: (key: string, fallback: string) => string;
  dialog?: { mode: 'add' | 'override' | 'replace'; key: string; value: string; error?: string };
  onOwner(owner: VaultLayerOwnerId): void;
  onTarget: (target: string) => void;
  onEnvironment: (environment: string) => void;
  onOpen(mode: 'add' | 'override' | 'replace', key?: string): void;
  onDialogChange(field: 'key' | 'value', value: string): void;
  onDialogSubmit: () => void;
  onDialogCancel: () => void;
  onHide(row: VaultLayerRow): void;
  onUnhide(row: VaultLayerRow): void;
  onRetry: () => void;
}

/** One level at a time: who owns the layer, then which profile or workspace, then the environment. */
export function VaultLayerPicker(props: VaultLayersViewProps) {
  const { owners, targets, environments, owner, target, environment, path, t } = props;
  const hint = owner && owners.find((o) => o.id === owner)?.hint;
  const level2 = owner ? targets[owner] : undefined;
  const showEnvironment = !!owner && (!level2 || !!target);
  return (
    <SettingsCard>
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>
            {t('vault.layers.title', 'Layer')}
            {path ? ' · ' + path : ''}
          </SettingsRowTitle>
          <SettingsRowDescription>
            {t('vault.layers.summary', 'Higher layers win, key by key. Saving writes only to the layer you pick.')}
          </SettingsRowDescription>
        </SettingsRowText>
      </SettingsRow>
      <div className="grid gap-3 px-4 pb-4">
        <div className="grid gap-1">
          <SettingsNote>{t('vault.layers.owner', 'Who it belongs to')}</SettingsNote>
          <Tabs value={owner ?? ''} onValueChange={(value) => props.onOwner(value as VaultLayerOwnerId)}>
            <TabsList aria-label={t('vault.layers.owner', 'Who it belongs to')}>
              {owners.map((o) => (
                <TabsTrigger key={o.id} value={o.id} disabled={o.disabled}>
                  {o.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {hint && <SettingsNote>{hint}</SettingsNote>}
        </div>
        {level2 && (
          <div className="grid gap-1">
            <SettingsNote>{level2.label}</SettingsNote>
            {level2.choices.length ? (
              <Tabs value={target ?? ''} onValueChange={props.onTarget}>
                <TabsList aria-label={level2.label}>
                  {level2.choices.map((choice) => (
                    <TabsTrigger key={choice.id} value={choice.id}>
                      {choice.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            ) : (
              <SettingsNote>{level2.empty}</SettingsNote>
            )}
          </div>
        )}
        {showEnvironment && (
          <div className="grid gap-1">
            <SettingsNote>{t('vault.layers.environment', 'Environment')}</SettingsNote>
            <Tabs value={environment ?? ''} onValueChange={props.onEnvironment}>
              <TabsList aria-label={t('vault.layers.environment', 'Environment')}>
                {environments.map((choice) => (
                  <TabsTrigger key={choice.id} value={choice.id}>
                    {choice.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <SettingsNote>
              {t('vault.layers.environmentHint', 'An environment overrides Default for each key.')}
            </SettingsNote>
          </div>
        )}
      </div>
    </SettingsCard>
  );
}

/** The layer view: picker, then the names this layer sees and where each comes from. Never values. */
export function VaultLayersView(props: VaultLayersViewProps) {
  const { rows, loading, error, notice, offline, busy, canManage, dialog, path, t } = props;
  const locked = busy || offline || !canManage;
  const target = path.split(' › ').slice(0, 1).concat(path.split(' › ').slice(-1)).join(' · ');
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <VaultLayerPicker {...props} />
      {!rows && !loading && !error && (
        <SettingsNote>{t('vault.layers.pick', 'Pick a layer to see and change its secrets.')}</SettingsNote>
      )}
      {offline && (
        <SettingsNote role="status">
          {t('vault.layers.offline', 'Your account is offline. Showing your saved copy. Changes need a connection.')}
        </SettingsNote>
      )}
      {error && (
        <div>
          <SettingsNote role="alert">{error}</SettingsNote>
          <Button variant="outline" disabled={busy} onClick={props.onRetry}>
            {t('vault.ui.tryAgain', 'Try again')}
          </Button>
        </div>
      )}
      {loading && <SettingsNote role="status">{t('vault.layers.loading', 'Loading…')}</SettingsNote>}
      {rows && !error && (
        <>
          <SettingsCard>
            {rows.length === 0 && (
              <SettingsRow>
                <SettingsRowText>
                  <SettingsRowTitle>{t('vault.layers.emptyTitle', 'No secrets here yet')}</SettingsRowTitle>
                  <SettingsRowDescription>
                    {t('vault.layers.emptyDetail', 'Nothing in this layer or below it.')}
                  </SettingsRowDescription>
                </SettingsRowText>
              </SettingsRow>
            )}
            {rows.map((row) => (
              <SettingsRow key={row.key}>
                <SettingsRowText>
                  <SettingsRowTitle>
                    <span className="font-mono">{row.key}</span>
                  </SettingsRowTitle>
                  <SettingsRowDescription>{row.source}</SettingsRowDescription>
                </SettingsRowText>
                <div className="flex flex-wrap gap-2">
                  {row.masked && row.own ? (
                    <Button variant="outline" disabled={locked} onClick={() => props.onUnhide(row)}>
                      {t('vault.layers.unhide', 'Unhide')}
                    </Button>
                  ) : row.own ? (
                    <Button variant="outline" disabled={locked} onClick={() => props.onOpen('replace', row.key)}>
                      {t('vault.layers.replace', 'Replace')}
                    </Button>
                  ) : (
                    <>
                      <Button variant="outline" disabled={locked} onClick={() => props.onOpen('override', row.key)}>
                        {t('vault.layers.override', 'Override here')}
                      </Button>
                      <Button variant="ghost" disabled={locked} onClick={() => props.onHide(row)}>
                        {t('vault.layers.hide', 'Hide here')}
                      </Button>
                    </>
                  )}
                </div>
              </SettingsRow>
            ))}
          </SettingsCard>
          <div className="flex justify-end">
            <Button variant="primary" disabled={locked} onClick={() => props.onOpen('add')}>
              {t('vault.layers.add', 'Add secret to')} {target}
            </Button>
          </div>
        </>
      )}
      {notice && <SettingsNote role="status">{notice}</SettingsNote>}
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open) props.onDialogCancel();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {dialog?.mode === 'add'
                ? t('vault.layers.addTitle', 'Add secret')
                : dialog?.mode === 'override'
                  ? t('vault.layers.override', 'Override here')
                  : t('vault.layers.replace', 'Replace')}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="gap-4">
            <DialogDescription>
              {t('vault.layers.savesIn', 'Saves only in')} {path}.{' '}
              {t('vault.layers.othersUnchanged', 'Other layers stay unchanged.')}
            </DialogDescription>
            <label className="grid gap-2 text-sm">
              {t('vault.layers.name', 'Name')}
              <Input
                value={dialog?.key ?? ''}
                readOnly={dialog?.mode !== 'add'}
                maxLength={512}
                onChange={(event) => props.onDialogChange('key', event.target.value)}
              />
            </label>
            <label className="grid gap-2 text-sm">
              {t('vault.layers.value', 'Value')}
              <Input
                type="password"
                autoComplete="off"
                value={dialog?.value ?? ''}
                onChange={(event) => props.onDialogChange('value', event.target.value)}
              />
            </label>
            {dialog?.error && <p role="alert">{dialog.error}</p>}
            <DialogFooter>
              <Button variant="ghost" onClick={props.onDialogCancel}>
                {t('vault.ui.cancel', 'Cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={busy || !dialog?.key.trim() || !dialog?.value.trim()}
                onClick={props.onDialogSubmit}
              >
                {t('vault.ui.save', 'Save')}
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}
