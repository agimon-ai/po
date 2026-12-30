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
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useRef } from 'react';

import { EnvironmentVariables } from './EnvironmentVariables';
import { profileKey, settingInput, type EnvironmentSettingsModel, type Translate } from './useEnvironmentSettings';

type Admin = NonNullable<EnvironmentSettingsModel['admin']>;
interface Props {
  model: EnvironmentSettingsModel;
  admin: Admin;
  explorer: NonNullable<Admin['explorer']>;
  t: Translate;
}
export function EnvironmentExplorer(props: Props) {
  const { model: m, admin: a, explorer, t } = props;
  const trigger = useRef<HTMLButtonElement | null>(null);
  const selector = useRef<HTMLButtonElement | null>(null);
  const { section, secretCount } = explorer;
  const catalog = m.state.status === 'ready' ? m.state.settings : undefined;
  const profiles = catalog?.profiles ?? [];
  const label = (id: string) => profiles.find((p) => p.id === id)?.label;
  const selected = label(a.id);
  const busy = !!m.busy || !!explorer.busy;
  const disabled = busy || !a.canManage || a.conflict;
  const preference = t('environment.settings.preference', 'Host preference');
  const manage = t('environment.settings.manage', 'Manage environments');
  const reset =
    a.id === 'default'
      ? t('environment.settings.clear', 'Clear value')
      : t('environment.settings.reset', 'Reset to Default');
  const tabs = {
    secrets: t('environment.explorer.secrets', 'Secrets'),
    variables: t('environment.explorer.variables', 'Variables'),
    settings: t('environment.explorer.settings', 'Settings'),
    access: t('environment.explorer.access', 'Access'),
  };
  const dialog = a.inDetail && !a.conflict && a.canManage;
  const notice = m.notice && (
    <SettingsNote role={m.notice.tone === 'error' ? 'alert' : 'status'}>{m.notice.text}</SettingsNote>
  );
  const loading = t('environment.settings.loading', 'Reading environments...');
  const retry = (
    <Button className="min-h-11" disabled={busy} onClick={m.reload}>
      {a.conflict ? t('environment.settings.reload', 'Reload') : t('environment.explorer.retry', 'Retry')}
    </Button>
  );
  const { details } = a;
  function content() {
    if (!selected)
      return <SettingsNote>{t('environment.settings.missing', 'Select an available environment.')}</SettingsNote>;
    if (!a.canManage)
      return <SettingsNote>{t('environment.explorer.owner', 'Only the owner can manage these details.')}</SettingsNote>;
    if (details === null)
      return (
        <SettingsNote role="alert">
          {section === 'variables'
            ? t('environment.variables.unavailable', 'Could not load variables.')
            : t('environment.settings.detailError', 'Could not read settings and plugin access.')}{' '}
          {retry}
        </SettingsNote>
      );
    if (!details) return <SettingsNote role="status">{loading}</SettingsNote>;
    if (section === 'variables') {
      if (a.conflict || !details.variables) return null;
      return (
        <EnvironmentVariables
          key={a.id + ':' + details.variables.revision}
          profile={selected}
          variables={details.variables.variables}
          save={a.saveVariables}
          disabled={disabled}
          t={t}
          error={m.notice?.tone === 'error' ? m.notice.text : undefined}
        />
      );
    }
    if (section === 'access')
      return details.grants.length ? (
        <SettingsCard>
          {details.grants.map((g) => (
            <SettingsRow className="flex-wrap" key={g.requestId}>
              <SettingsRowText className="wrap-anywhere">
                <SettingsRowTitle>{g.caller}</SettingsRowTitle>
                <SettingsRowDescription>
                  {[
                    g.namespace + '/' + g.key,
                    label(g.sourceId) ?? g.sourceId,
                    g.purpose,
                    g.destination,
                    new Date(g.expiresAt).toLocaleString(),
                  ].join(' · ')}
                </SettingsRowDescription>
              </SettingsRowText>
              <Button
                className="min-h-11"
                variant="outline"
                disabled={disabled}
                onClick={(e) => {
                  trigger.current = e.currentTarget;
                  a.setGrant(g);
                }}
              >
                {t('environment.settings.revoke', 'Revoke')}…
              </Button>
            </SettingsRow>
          ))}
        </SettingsCard>
      ) : (
        <SettingsNote>
          {t('environment.explorer.noAccess', 'No plugin access in')} {selected}
        </SettingsNote>
      );
    return details.settings.length ? (
      <SettingsCard>
        {details.settings.map((s) => {
          const value = s.value ?? details.defaults.find((d) => d.key === s.key && d.caller === s.caller)?.value;
          const source =
            s.value !== undefined
              ? selected
              : value !== undefined
                ? t('environment.settings.inherited', 'From Default')
                : t('environment.explorer.none', 'No fallback');
          return (
            <SettingsRow className="flex-wrap" key={JSON.stringify([s.caller, s.key])}>
              <SettingsRowText className="wrap-anywhere">
                <SettingsRowTitle>
                  {s.caller} / {s.label}
                </SettingsRowTitle>
                <SettingsRowDescription>
                  {value === undefined
                    ? t('environment.settings.unset', 'Not set')
                    : value === ''
                      ? t('environment.settings.empty', 'Empty string')
                      : String(value)}{' '}
                  · {source}
                </SettingsRowDescription>
              </SettingsRowText>
              <Button
                className="min-h-11"
                variant="outline"
                disabled={disabled}
                onClick={(e) => {
                  trigger.current = e.currentTarget;
                  a.setEditing({ setting: s, draft: String(value ?? '') });
                }}
              >
                {t('environment.settings.edit', 'Edit')}
              </Button>
              {s.value !== undefined && (
                <Button
                  className="min-h-11"
                  variant="ghost"
                  disabled={disabled}
                  onClick={(e) => {
                    trigger.current = e.currentTarget;
                    a.setEditing({ setting: s, draft: '', confirmReset: true });
                  }}
                >
                  {reset}
                </Button>
              )}
            </SettingsRow>
          );
        })}
      </SettingsCard>
    ) : (
      <SettingsNote>{t('environment.explorer.noSettings', 'No settings declared.')}</SettingsNote>
    );
  }
  const { editing, grant } = a;
  const retiring = m.confirmDelete;
  const creating = a.page === 'create';
  const rename = m.renaming;
  const managing = !editing && !grant && !retiring && !creating && !rename && !a.preference;
  const name = rename?.label ?? m.newLabel;
  const duplicate = profiles.some(
    (p) =>
      p.id !== rename?.id && (p.label.toLowerCase() === name.trim().toLowerCase() || (creating && p.key === m.newKey)),
  );
  const invalidKey = creating && !/^[a-z][a-z0-9-]{0,31}$/u.test(m.newKey);
  const invalid =
    ((!!rename || creating) && (!name.trim() || duplicate || invalidKey)) ||
    (!!editing && !editing.confirmReset && settingInput(editing.setting.type, editing.draft) === undefined);
  const pinned = t('environment.settings.pinned', 'Pinned sessions keep their choice.');
  const add = t('environment.explorer.new', 'New environment');
  const prefer = t('environment.settings.prefer', 'Use as host preference');
  const revoke = t('environment.settings.revoke', 'Revoke');
  const title = editing
    ? editing.confirmReset
      ? reset
      : t('environment.explorer.edit', 'Edit setting')
    : grant
      ? t('environment.explorer.revoke', 'Revoke access')
      : retiring
        ? t('environment.settings.remove', 'Retire')
        : creating
          ? add
          : rename
            ? t('environment.settings.rename', 'Rename')
            : a.preference
              ? preference
              : manage;
  function submit() {
    if (disabled || invalid) return;
    if (editing) return a.save(editing.setting, !!editing.confirmReset);
    if (grant) return a.revoke(grant);
    if (retiring) return m.remove(retiring);
    if (a.preference) return m.makeDefault(a.preference);
    if (creating) return m.create();
    return rename ? m.rename() : undefined;
  }
  return (
    <>
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-3">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={selector}
                variant="outline"
                disabled={busy || !profiles.length}
                className="min-h-11 max-w-full"
              >
                <span className="truncate">
                  {t('environment.explorer.viewing', 'Viewing:')} {selected ?? a.id}
                </span>
                <ChevronDownIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {profiles.map((p) => (
                <DropdownMenuItem
                  className="min-h-11 wrap-anywhere"
                  key={p.id}
                  disabled={busy}
                  onSelect={() => a.onSelectEnvironment(p.id, p.label)}
                >
                  {p.label}
                  {p.id === catalog?.defaultId ? ' · ' + preference : ''}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            className="min-h-11 text-po-green underline"
            disabled={!catalog || disabled}
            onClick={(e) => {
              trigger.current = e.currentTarget;
              a.setPage('catalog');
            }}
          >
            {manage}
          </Button>
        </div>
        <SettingsNote>{t('environment.explorer.browsing', 'Browsing won’t switch your session.')}</SettingsNote>
      </div>
      {!dialog && notice}
      {a.conflict && retry}
      {!catalog &&
        (m.state.status === 'loading' ? (
          <SettingsNote role="status">{loading}</SettingsNote>
        ) : (
          <SettingsNote role="alert">
            {m.state.status === 'error'
              ? m.state.error
              : t('environment.settings.unavailable', 'Environments are unavailable here.')}{' '}
            {retry}
          </SettingsNote>
        ))}
      <Tabs
        value={section}
        onValueChange={(v) => {
          if (!busy && (v === 'secrets' || v === 'variables' || v === 'settings' || v === 'access'))
            explorer.onSectionChange(v);
        }}
      >
        <TabsList
          aria-label={t('environment.explorer.sections', 'Vault sections')}
          className="h-auto min-h-12 w-full flex-wrap sm:w-fit"
        >
          {Object.entries(tabs).map(([key, text]) => (
            <TabsTrigger
              key={key}
              value={key}
              disabled={busy}
              {...(key === 'secrets' ? { id: 'vault-secrets-tab', 'aria-controls': 'vault-secrets-panel' } : {})}
              className="min-h-11 flex-1 whitespace-nowrap sm:min-w-28"
            >
              {text}
              {key === 'secrets' && secretCount !== undefined ? ' (' + secretCount + ')' : ''}
            </TabsTrigger>
          ))}
        </TabsList>
        {section !== 'secrets' && (
          <TabsContent value={section} className="pt-3">
            {catalog && content()}
          </TabsContent>
        )}
      </Tabs>
      <Dialog
        open={dialog}
        onOpenChange={(open) => {
          if (!open && !busy) a.close();
        }}
      >
        <DialogContent
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const button = trigger.current;
            if (button?.isConnected && !button.disabled) button.focus();
            else selector.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <DialogBody className="wrap-anywhere">
            <DialogDescription>
              {editing ? (
                <>
                  {selected} · {editing.setting.caller} / {editing.setting.label} ·{' '}
                  {editing.confirmReset
                    ? a.id === 'default'
                      ? t(
                          'environment.settings.clearConfirm',
                          'Clear this value in Default? Environments using it will lose this fallback.',
                        )
                      : t(
                          'environment.settings.resetConfirm',
                          'Remove this override? This setting will use Default if available.',
                        )
                    : t('environment.settings.public', 'Not a secret. Changes apply only here.')}
                </>
              ) : grant ? (
                <>
                  {[
                    selected,
                    grant.caller,
                    grant.namespace + '/' + grant.key,
                    grant.destination,
                    grant.workspaceId,
                    grant.sessionId,
                    grant.requestId,
                  ].join(' · ')}
                  . {t('environment.settings.sent', 'Revoking cannot undo requests already sent.')}
                </>
              ) : retiring ? (
                <>
                  {label(retiring)} ·{' '}
                  {t(
                    'environment.settings.retire',
                    'Retirement requires no pinned sessions, saved values or active access. Usage must be verified.',
                  )}
                </>
              ) : creating ? (
                t(
                  'environment.settings.unique',
                  'Use a unique name. The key stays the same if you rename the environment.',
                )
              ) : rename ? (
                label(rename.id)
              ) : a.preference ? (
                <>
                  {label(a.preference)} · {pinned}
                </>
              ) : (
                pinned
              )}
            </DialogDescription>
            {notice}
            {managing &&
              profiles.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    className="min-h-11"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      a.onSelectEnvironment(p.id, p.label);
                      a.close();
                    }}
                  >
                    {p.label}
                    {p.id === a.id ? ' · ' + t('environment.explorer.current', 'Viewing') : ''}
                  </Button>
                  {p.id === catalog?.defaultId ? (
                    <SettingsNote>{preference}</SettingsNote>
                  ) : (
                    <Button
                      className="min-h-11"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => a.setPreference(p.id)}
                    >
                      {prefer}
                    </Button>
                  )}
                  {p.id !== 'default' && (
                    <Button className="min-h-11" disabled={disabled} onClick={() => m.setRenaming(p)}>
                      {t('environment.settings.rename', 'Rename')}
                    </Button>
                  )}
                  {p.id !== 'default' && p.id !== catalog?.defaultId && (
                    <Button
                      className="min-h-11"
                      variant="danger-outline"
                      disabled={disabled}
                      onClick={() => m.setConfirmDelete(p.id)}
                    >
                      {t('environment.settings.remove', 'Retire')}
                    </Button>
                  )}
                </div>
              ))}
            <form
              className="grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              {(creating || rename) && (
                <label className="grid gap-2 text-sm">
                  {t('environment.settings.label', 'Label')}
                  <Input
                    disabled={disabled}
                    value={name}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (rename) m.setRenaming({ ...rename, label: next });
                      else {
                        m.setNewLabel(next);
                        m.setNewKey(profileKey(next));
                      }
                    }}
                  />
                </label>
              )}
              {creating && (
                <label className="grid gap-2 text-sm">
                  {t('environment.settings.key', 'Key')}
                  <Input disabled={disabled} value={m.newKey} onChange={(e) => m.setNewKey(e.target.value)} />
                </label>
              )}
              {editing && !editing.confirmReset && (
                <label className="grid gap-2 text-sm">
                  {editing.setting.label} ({editing.setting.type})
                  <Input
                    disabled={disabled}
                    value={editing.draft}
                    onChange={(e) => a.setEditing({ ...editing, draft: e.target.value })}
                  />
                </label>
              )}
              {(creating || rename) && duplicate && (
                <p role="alert">{t('environment.explorer.duplicate', 'This name or key already exists.')}</p>
              )}
              {invalidKey && name.trim() && (
                <p role="alert">
                  {t(
                    'environment.explorer.key',
                    'Start with a lowercase letter. Use up to 32 lowercase letters, digits or hyphens.',
                  )}
                </p>
              )}
              <DialogFooter>
                <Button className="min-h-11" type="button" variant="ghost" disabled={busy} onClick={a.close}>
                  {t('environment.settings.cancel', 'Cancel')}
                </Button>
                {managing ? (
                  <Button
                    type="button"
                    className="min-h-11"
                    variant="primary"
                    disabled={disabled}
                    onClick={() => a.setPage('create')}
                  >
                    {add}
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    className="min-h-11"
                    variant={retiring || grant || editing?.confirmReset ? 'danger-outline' : 'primary'}
                    disabled={disabled || invalid}
                  >
                    {creating
                      ? t('environment.settings.create', 'Create')
                      : retiring
                        ? t('environment.settings.confirm', 'Confirm retirement')
                        : grant
                          ? revoke
                          : editing?.confirmReset
                            ? reset
                            : a.preference
                              ? prefer
                              : t('environment.settings.save', 'Save')}
                  </Button>
                )}
              </DialogFooter>
            </form>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
