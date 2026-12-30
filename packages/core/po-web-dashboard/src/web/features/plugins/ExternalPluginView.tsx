import { t, useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  Switch,
  Tabs,
  TabsContent,
  SettingsCard,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Spinner,
} from '@agimon-ai/po-web-components';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import type { ExternalServerRow, PluginEntry, SignInTarget } from '../../../types/plugins';
import type { ServerEnvironmentAuth } from '../../lib/pluginEnvironmentAuth';
import { PluginEnvironmentAuthCard } from './PluginEnvironmentAuthCard';
import { PluginHeader, PluginTabs } from './PluginShell';

export interface ServerEnvironmentAuthView {
  serverName: string;
  pluginName: string;
  workspaceName?: string;
  environments: readonly ServerEnvironmentAuth[];
  refreshing?: boolean;
  checkingEnvironmentId?: string;
  error?: string;
  lastReadLabel?: string;
  signingInEnvironmentId?: string;
  signInUrl?: string;
  signInBusy?: boolean;
  disabled?: boolean;
  onCheckEnvironment: (environmentId: string) => void;
  onSignInEnvironment: (environmentId: string) => void;
  onCancelSignIn?: () => void;
  onAddKeyEnvironment: (environmentId: string) => void;
  onRetry?: () => void;
}

export type ExternalTab = 'information' | 'technical' | 'settings';
export interface ExternalPluginViewProps {
  plugin: PluginEntry;
  tab?: ExternalTab;
  focusDomains?: boolean;
  onTabChange?: (tab: ExternalTab) => void;
  version?: string;
  /** Verified marketplace update review, separate from enablement and domain membership. */
  marketplaceUpdate?: ReactNode;
  /** Optional host/workspace scope switch shown opposite Back in the page header. */
  scopeSwitch?: ReactNode;
  uploaded: boolean;
  /** Remote source URL or identifier when not uploaded directly. */
  originSource?: string;
  /** True when the plugin's files on disk are missing and need `po sync`. */
  missing?: boolean;
  /** The folder Po keeps the plugin in, when the host says. */
  savedIn?: string;
  skills: readonly string[];
  hooks: number;
  /** Every domain in this scope, in the order the host lists them. */
  domains: readonly string[];
  /** The domains that list this plugin. */
  inDomains: readonly string[];
  enabled: boolean;
  /** Which file domain changes affect: "Editing this computer. sample-site can keep its own." */
  scopeNote: string;
  servers: readonly ExternalServerRow[];
  /** Per-environment saved authentication, connection status, and account identity cards. */
  environmentAuth?: readonly ServerEnvironmentAuthView[];
  /** Where the states come from ("Check connects them from sample-site."), or why there are none. */
  serversNote: string;
  serverError?: string;
  signInError?: string;
  hostName?: string;
  scopeLabel?: string;
  locked?: boolean;
  /** A server action in flight, by server name; '' is the whole check. */
  serverBusy?: string;
  /** False until there is a workspace to check the servers in. */
  canCheck: boolean;
  error?: string;
  busy?: boolean;
  offline?: boolean;
  /** The server whose Add key dialog is open. */
  keyFor?: ExternalServerRow;
  keySaving?: boolean;
  keyError?: string;
  /** True when the plugin can be deleted in the current scope (deletable && host scope). */
  canDelete?: boolean;
  removableOnHost?: boolean;
  deleting?: boolean;
  onDelete?: () => void;
  onBack: () => void;
  onToggleDomain: (domain: string, on: boolean) => void;
  onEverywhere: () => void;
  onTurnOff: () => void;
  onCheckServers?: () => void;
  signIn?: {
    server: string;
    targets: readonly SignInTarget[];
    initial?: string;
    sessionLabel?: string;
    waiting?: boolean;
    busy?: boolean;
    onConfirm: (id: string) => void;
    onCancel: () => void;
  };
  onSignIn: (server: string) => void;
  onAddKey: (server: string) => void;
  onSaveKeys: (values: Readonly<Record<string, string>>) => void;
  onCloseKey: () => void;
}

/** A Codex or Claude Code plugin's page: where it loads, its MCP servers and what else it brings. */
export function ExternalPluginView(props: ExternalPluginViewProps) {
  const t = useT();
  const { plugin } = props;
  const [fallback, setFallback] = useState<ExternalTab>('information');
  const active = props.tab ?? fallback;
  const select = (value: ExternalTab) => {
    setFallback(value);
    props.onTabChange?.(value);
  };
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const subtitle = props.uploaded
    ? t('webDashboard.plugins.external.uploaded', 'Uploaded')
    : (props.originSource ?? plugin.publisher);
  const everywhere = props.enabled && props.inDomains.length === 0;
  const statusLabel = !props.enabled
    ? t('webDashboard.plugins.state.off', 'Off')
    : everywhere
      ? t('webDashboard.plugins.state.onEverywhere', 'On everywhere')
      : t('webDashboard.plugins.external.onIn', 'On in {domains}', { domains: listOf(props.inDomains) });
  return (
    <SettingsPage className="@container w-full gap-6">
      <PluginHeader
        plugin={plugin}
        onBack={props.onBack}
        scopeSwitch={
          props.scopeSwitch ??
          (props.scopeLabel ? (
            <SettingsNote>
              {t('webDashboard.plugins.scope.viewing', 'Viewing')} {props.scopeLabel}
            </SettingsNote>
          ) : null)
        }
        source={subtitle}
        status={<span className={props.enabled ? 'text-po-green' : 'text-po-dim'}>{statusLabel}</span>}
      />
      <div className="mx-auto w-full max-w-5xl space-y-6 px-4 sm:px-10">
        {props.offline ? (
          <SettingsNote role="status" className="rounded-md border border-po-border bg-po-panel px-4 py-3">
            {t(
              'webDashboard.plugins.external.offline',
              "This computer isn't answering right now. You can look around; changes will work again once it's back.",
            )}
          </SettingsNote>
        ) : null}
        {props.missing ? (
          <SettingsNote
            role="status"
            className="flex items-start gap-2.5 rounded-md border border-po-edge-yellow bg-po-tint-yellow px-4 py-3 text-po-hi"
          >
            <AlertIcon aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-po-yellow" />
            <span>
              {t(
                'webDashboard.plugins.external.missingFiles',
                'Files for this plugin are missing on disk. Run po sync on this computer to restore it.',
              )}
            </span>
          </SettingsNote>
        ) : null}
        {props.error ? (
          <SettingsNote
            role="alert"
            className="rounded-md border border-po-edge-red bg-po-tint-red px-4 py-3 text-po-red"
          >
            {props.error}
          </SettingsNote>
        ) : null}
        <Tabs
          activationMode="manual"
          value={active}
          onValueChange={(v) => select(v as ExternalTab)}
          className="flex flex-col gap-6"
        >
          <PluginTabs />
          <TabsContent value="information" className="space-y-6">
            <section className="space-y-3">
              <h2 className="text-lg font-semibold text-po-hi">
                {t('webDashboard.plugins.detail.adds', 'What this plugin adds')}
              </h2>
              <SettingsCard>
                <SettingsRow>
                  <SettingsRowText>
                    <SettingsRowTitle>
                      {!props.servers.length
                        ? t('webDashboard.plugins.detail.declaredServers', 'Declared servers: {count}', { count: 0 })
                        : props.servers.length === 1
                          ? t('webDashboard.plugins.external.serverSingle', '1 server')
                          : t('webDashboard.plugins.external.serverCount', '{count} servers', {
                              count: props.servers.length,
                            })}
                    </SettingsRowTitle>
                    {props.servers.length > 0 ? (
                      <SettingsRowDescription>
                        {t(
                          'webDashboard.plugins.external.serverSettings',
                          'Declared by this plugin. Check status in Settings.',
                        )}
                      </SettingsRowDescription>
                    ) : null}
                  </SettingsRowText>
                  <Button className="min-h-11" onClick={() => select('settings')}>
                    {t('webDashboard.plugins.detail.openSettings', 'Open settings')}
                  </Button>
                </SettingsRow>
              </SettingsCard>
              <Button className="min-h-11" onClick={() => select('technical')}>
                {t('webDashboard.plugins.detail.viewDomains', 'View domains')}
              </Button>
            </section>
          </TabsContent>
          <TabsContent value="technical" className="space-y-6">
            <WhereItLoads {...props} />
            {props.skills.length || props.hooks ? (
              <SettingsCard>
                {props.skills.length > 0 ? (
                  <SettingsRow>
                    <SettingsRowText>
                      <SettingsRowTitle>{t('webDashboard.plugins.external.skills', 'Skills')}</SettingsRowTitle>
                      <SettingsRowDescription className="wrap-anywhere">
                        {props.skills.join(', ')}
                      </SettingsRowDescription>
                    </SettingsRowText>
                  </SettingsRow>
                ) : null}
                {props.hooks > 0 ? (
                  <SettingsRow>
                    <SettingsRowText>
                      <SettingsRowTitle>
                        {props.hooks === 1
                          ? t('webDashboard.plugins.external.hookSingle', '1 hook')
                          : t('webDashboard.plugins.external.hooksCount', '{count} hooks', { count: props.hooks })}
                      </SettingsRowTitle>
                      <SettingsRowDescription>
                        {t('webDashboard.plugins.external.hooksIgnored', 'Po does not run hooks.')}
                      </SettingsRowDescription>
                    </SettingsRowText>
                  </SettingsRow>
                ) : null}
              </SettingsCard>
            ) : null}
            {props.version || props.savedIn ? (
              <footer className="border-t border-po-border-soft pt-4 text-sm text-po-dim wrap-anywhere">
                {props.version ? (
                  <p>
                    {t('webDashboard.plugins.detail.version', 'Version')} {props.version}
                  </p>
                ) : null}
                {props.savedIn ? (
                  <p>
                    {t('webDashboard.plugins.external.savedIn', 'Saved in')}{' '}
                    <span className="font-mono">{props.savedIn}</span>
                  </p>
                ) : null}
              </footer>
            ) : null}
          </TabsContent>
          <TabsContent value="settings" className="space-y-4">
            {props.marketplaceUpdate}
            {props.servers.length > 0 || (props.environmentAuth?.length ?? 0) > 0 ? <McpServers {...props} /> : null}
            {(props.canDelete && props.onDelete) || props.removableOnHost ? (
              <SettingsCard>
                <SettingsRow>
                  <SettingsRowText>
                    <SettingsRowTitle>
                      {t('webDashboard.plugins.external.removeSection', 'Remove plugin')}
                    </SettingsRowTitle>
                    <SettingsRowDescription>
                      {props.removableOnHost && props.hostName
                        ? t('webDashboard.plugins.external.switchToRemove', 'Switch to {host} to remove this plugin.', {
                            host: props.hostName,
                          })
                        : props.hostName
                          ? t(
                              'webDashboard.plugins.external.removeHost',
                              'Removes this plugin from {host} and the domains that list it.',
                              { host: props.hostName },
                            )
                          : t(
                              'webDashboard.plugins.external.deleteDescription',
                              'Removes this plugin from this computer and from the domains that list it.',
                            )}
                    </SettingsRowDescription>
                  </SettingsRowText>
                  {props.canDelete && props.onDelete ? (
                    <Button
                      ref={deleteButton}
                      className="min-h-11"
                      variant="danger-outline"
                      disabled={props.locked || props.offline || props.busy || props.deleting}
                      onClick={() => setConfirmDelete(true)}
                    >
                      {t('webDashboard.plugins.external.deletePlugin', 'Delete plugin')}
                    </Button>
                  ) : null}
                </SettingsRow>
              </SettingsCard>
            ) : null}
            {props.version && !props.uploaded ? (
              <SettingsNote>
                {t('webDashboard.plugins.detail.version', 'Version')} {props.version}
              </SettingsNote>
            ) : null}
            {!props.removableOnHost &&
            !props.canDelete &&
            !props.marketplaceUpdate &&
            !props.servers.length &&
            !props.environmentAuth?.length ? (
              <SettingsNote>
                {t('webDashboard.plugins.detail.noSettings', 'This plugin has no settings here.')}
              </SettingsNote>
            ) : null}
          </TabsContent>
        </Tabs>
      </div>
      <AddKeyDialog {...props} />
      <Dialog open={confirmDelete} onOpenChange={(open) => (props.deleting ? undefined : setConfirmDelete(open))}>
        <DialogContent
          onCloseAutoFocus={(event) => {
            if (deleteButton.current) {
              event.preventDefault();
              deleteButton.current.focus();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle className="first-letter:normal-case">
              {t('webDashboard.plugins.external.deleteConfirmTitle', 'Delete {name}?', { name: plugin.name })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription className="text-base text-po-text">
              {t(
                'webDashboard.plugins.external.deleteConfirmBody',
                'This removes {name} from this computer and disables it across domains. You can add it again later.',
                { name: plugin.name },
              )}
            </DialogDescription>
          </DialogBody>
          <DialogFooter className="px-4 pb-4">
            <Button type="button" disabled={props.deleting} onClick={() => setConfirmDelete(false)}>
              {t('webDashboard.common.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={!props.canDelete || props.locked || props.offline || props.busy || props.deleting}
              onClick={() => {
                setConfirmDelete(false);
                props.onDelete?.();
              }}
            >
              {props.deleting ? (
                <Spinner label={t('webDashboard.plugins.external.deleting', 'Deleting')} className="h-3.5 w-3.5" />
              ) : null}
              {t('webDashboard.plugins.external.deletePlugin', 'Delete plugin')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPage>
  );
}

/** "a", "a and b", "a, b and c". */
function listOf(names: readonly string[]): string {
  return names.length < 2
    ? names.join('')
    : t('webDashboard.plugins.external.listAnd', '{items} and {last}', {
        items: names.slice(0, -1).join(', '),
        last: names.at(-1)!,
      });
}

function WhereItLoads({
  focusDomains,
  domains,
  inDomains,
  enabled,
  scopeNote,
  locked,
  busy,
  offline,
  onToggleDomain,
  onEverywhere,
  onTurnOff,
}: ExternalPluginViewProps) {
  const t = useT();
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focusDomains) section.current?.focus();
  }, [focusDomains]);
  const title = t('webDashboard.plugins.external.domains', 'Domains');
  const everywhere = enabled && inDomains.length === 0;
  const summary = !enabled
    ? t('webDashboard.plugins.external.off', 'Off. Pick a domain, or Everywhere, to turn it on.')
    : everywhere
      ? t('webDashboard.plugins.external.everywhere', 'On everywhere. Every session gets it.')
      : t('webDashboard.plugins.external.domainImpact', 'New sessions in the selected domains get this plugin.');
  const disabled = locked === true || busy === true || offline === true;
  return (
    <section
      ref={section}
      id="domains"
      tabIndex={-1}
      aria-label={title}
      className="space-y-4 focus-visible:ring-2 focus-visible:ring-po-green"
    >
      <div>
        {domains.length === 0 ? <h2 className="font-semibold text-po-hi">{title}</h2> : null}
        {domains.map((domain, index) => (
          <div
            key={domain}
            className="flex min-h-14 items-center justify-between gap-3 border-b border-po-border-soft py-3"
          >
            <div className="min-w-0 wrap-anywhere">
              {index === 0 ? <h2 className="font-semibold text-po-hi">{title}</h2> : null}
              <p className="text-sm text-po-dim">{domain}</p>
            </div>
            <Switch
              aria-label={domain}
              checked={enabled && inDomains.includes(domain)}
              disabled={disabled}
              onCheckedChange={(on) => onToggleDomain(domain, on)}
            />
          </div>
        ))}
      </div>
      <p className="text-sm text-po-dim wrap-anywhere">
        {scopeNote} {summary}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant={everywhere ? 'subtle' : 'ghost'}
          aria-pressed={everywhere}
          className="min-h-11"
          disabled={disabled || everywhere}
          onClick={onEverywhere}
        >
          {t('webDashboard.plugins.external.everywhereChip', 'Everywhere')}
        </Button>
        {busy ? (
          <Spinner
            label={t('webDashboard.plugins.external.saving', 'Saving')}
            className="h-4 w-4 self-center text-po-green"
          />
        ) : null}
        <Button className="min-h-11" disabled={disabled || !enabled} onClick={onTurnOff}>
          {t('webDashboard.plugins.turnOff', 'Turn off')}
        </Button>
      </div>
    </section>
  );
}

function serverStatus(status: ExternalServerRow['status']): string {
  switch (status) {
    case 'connected':
      return t('webDashboard.plugins.external.status.connected', 'Connected');
    case 'needs-sign-in':
      return t('webDashboard.plugins.external.signInNeeded', 'Sign-in needed');
    case 'needs-key':
      return t('webDashboard.plugins.external.keyNeeded', 'Key needed');
    case 'failed':
      return t('webDashboard.plugins.external.status.failed', "Didn't connect");
    case 'not-checked':
      return t('webDashboard.plugins.external.status.notChecked', 'Not checked');
  }
}

export function McpServers({
  signIn,
  servers,
  environmentAuth,
  serversNote,
  serverError,
  signInError,
  locked,
  serverBusy,
  canCheck,
  offline,
  onCheckServers,
  onSignIn,
  onAddKey,
}: Pick<
  ExternalPluginViewProps,
  | 'servers'
  | 'environmentAuth'
  | 'serversNote'
  | 'serverError'
  | 'signInError'
  | 'locked'
  | 'serverBusy'
  | 'canCheck'
  | 'offline'
  | 'onCheckServers'
  | 'onSignIn'
  | 'onAddKey'
  | 'signIn'
>) {
  const t = useT();
  if (environmentAuth && environmentAuth.length > 0) {
    return (
      <div className="flex flex-col gap-6">
        {serverError || signInError ? (
          <SettingsNote
            role="alert"
            className="flex items-start gap-2.5 rounded-md border border-po-edge-red bg-po-tint-red px-4 py-3 text-po-red"
          >
            <AlertIcon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{serverError ?? signInError}</span>
          </SettingsNote>
        ) : null}
        {environmentAuth.map((card) => (
          <div key={card.serverName} className="flex flex-col gap-3">
            <PluginEnvironmentAuthCard
              serverName={card.serverName}
              pluginName={card.pluginName}
              environments={card.environments}
              refreshing={card.refreshing === true}
              signInBusy={card.signInBusy === true}
              disabled={locked === true || offline === true || card.disabled === true}
              {...(card.workspaceName === undefined ? {} : { workspaceName: card.workspaceName })}
              {...(card.checkingEnvironmentId === undefined
                ? {}
                : { checkingEnvironmentId: card.checkingEnvironmentId })}
              {...(card.error === undefined ? {} : { error: card.error })}
              {...(card.lastReadLabel === undefined ? {} : { lastReadLabel: card.lastReadLabel })}
              {...(card.signingInEnvironmentId === undefined
                ? {}
                : { signingInEnvironmentId: card.signingInEnvironmentId })}
              {...(card.signInUrl === undefined ? {} : { signInUrl: card.signInUrl })}
              onCheck={card.onCheckEnvironment}
              onSignIn={card.onSignInEnvironment}
              onAddKey={card.onAddKeyEnvironment}
              {...(card.onCancelSignIn === undefined ? {} : { onCancelSignIn: card.onCancelSignIn })}
              {...(card.onRetry === undefined ? {} : { onRetry: card.onRetry })}
            />
            {signIn?.server === card.serverName ? (
              <SettingsCard>
                <SignInScope {...signIn} />
              </SettingsCard>
            ) : null}
          </div>
        ))}
      </div>
    );
  }
  return (
    <>
      <h2 className="text-lg font-semibold text-po-hi">
        {t('webDashboard.plugins.external.connections', 'Connections')}
      </h2>
      <p className="text-sm text-po-text">{serversNote}</p>
      {serverError || signInError ? (
        <p className="text-sm text-po-red" role="alert">
          {serverError ?? signInError}
        </p>
      ) : null}
      {canCheck &&
      !serverError &&
      serverBusy === undefined &&
      servers.some((row) => row.status === 'not-checked' && !row.pluginOwner) ? (
        <p className="text-sm text-po-dim">
          {t(
            'webDashboard.plugins.external.unverified',
            'Po could not verify a server owner. Check workspace servers before signing in or adding keys. If this persists, check the plugin source and host version.',
          )}
        </p>
      ) : null}
      <Button
        className="min-h-11 h-auto whitespace-normal"
        disabled={locked || offline || !canCheck || serverBusy !== undefined}
        onClick={onCheckServers}
      >
        {serverBusy === '' ? (
          <Spinner label={t('webDashboard.plugins.onboarding.pill.checking', 'Checking')} className="h-3.5 w-3.5" />
        ) : null}
        {t('webDashboard.plugins.external.checkWorkspace', 'Check workspace servers')}
      </Button>
      <SettingsCard>
        <ul aria-label={t('webDashboard.plugins.external.mcpServers', 'MCP servers')} className="flex flex-col">
          {servers.map((server) => {
            const status = serverStatus(server.status);

            const busy = locked || serverBusy !== undefined || Boolean(serverError);
            return (
              <li key={server.name} className="divide-y divide-po-border-soft">
                <SettingsRow>
                  <SettingsRowText className="wrap-anywhere">
                    <SettingsRowTitle>{server.name}</SettingsRowTitle>
                    <SettingsRowDescription>
                      {server.signingIn ? (
                        <>
                          <Spinner className="h-3 w-3" /> {t('webDashboard.plugins.external.waiting', 'Waiting')}
                        </>
                      ) : (
                        status
                      )}
                      {server.pluginOwner ? ' · ' + server.pluginOwner.pluginName : null}
                    </SettingsRowDescription>
                    {server.error ? (
                      <SettingsRowDescription className="text-po-red">{server.error}</SettingsRowDescription>
                    ) : null}
                    {server.signInUrl ? (
                      <SettingsRowDescription>
                        <a
                          href={server.signInUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="text-po-blue hover:underline"
                        >
                          {t('webDashboard.plugins.external.openSignIn', 'Open the sign-in page')}
                        </a>{' '}
                        {t('webDashboard.plugins.external.comeBack', "and come back here when you're done.")}
                      </SettingsRowDescription>
                    ) : null}
                  </SettingsRowText>
                  {server.pluginOwner && server.oauthEligible && !server.signingIn && signIn?.server !== server.name ? (
                    <Button className="min-h-11" disabled={offline || busy} onClick={() => onSignIn(server.name)}>
                      {t('webDashboard.contributedSettings.signIn', 'Sign in')}
                    </Button>
                  ) : server.pluginOwner && server.status === 'needs-key' ? (
                    <Button className="min-h-11" disabled={offline || busy} onClick={() => onAddKey(server.name)}>
                      {t('webDashboard.plugins.external.addKey', 'Add key')}
                    </Button>
                  ) : null}
                </SettingsRow>
                {signIn?.server === server.name && <SignInScope {...signIn} />}
              </li>
            );
          })}
        </ul>
      </SettingsCard>
    </>
  );
}

function AddKeyDialog({
  plugin,
  keyFor,
  keySaving,
  offline,
  locked,
  keyError,
  onSaveKeys,
  onCloseKey,
}: ExternalPluginViewProps) {
  return (
    <Dialog open={keyFor !== undefined} onOpenChange={(open) => (open || keySaving ? undefined : onCloseKey())}>
      {keyFor ? (
        <KeyForm
          key={keyFor.name}
          plugin={plugin.name}
          server={keyFor}
          saving={keySaving === true}
          disabled={offline === true || locked === true}
          {...(keyError === undefined ? {} : { error: keyError })}
          onSave={onSaveKeys}
          onCancel={onCloseKey}
        />
      ) : null}
    </Dialog>
  );
}

function KeyForm({
  plugin,
  server,
  saving,
  disabled,
  error,
  onSave,
  onCancel,
}: {
  plugin: string;
  server: ExternalServerRow;
  saving: boolean;
  disabled: boolean;
  error?: string;
  onSave: (values: Readonly<Record<string, string>>) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [values, setValues] = useState<Record<string, string>>({});
  const complete = server.missingKeys.every((name) => (values[name] ?? '') !== '');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (complete && !saving && !disabled) onSave(values);
  };
  return (
    <DialogContent>
      <form onSubmit={submit}>
        <DialogHeader>
          <DialogTitle className="first-letter:normal-case">
            {t('webDashboard.plugins.external.addKeyTitle', 'Add a key for {server}', { server: server.name })}
          </DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <DialogDescription className="text-base text-po-text">
            {server.missingKeys.length === 1
              ? t(
                  'webDashboard.plugins.external.keyOne',
                  '{server} asks for a key. Po keeps it in the Vault on this computer and never shows it to the model.',
                  { server: server.name },
                )
              : t(
                  'webDashboard.plugins.external.keyMany',
                  '{server} asks for these keys. Po keeps them in the Vault on this computer and never shows them to the model.',
                  { server: server.name },
                )}
          </DialogDescription>
          {server.missingKeys.map((name) => (
            <div key={name} className="flex flex-col gap-1.5">
              <Label htmlFor={`key-${name}`} className="font-mono">
                {name}
              </Label>
              <Input
                id={`key-${name}`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={values[name] ?? ''}
                onChange={(event) => setValues((current) => ({ ...current, [name]: event.target.value }))}
                className="font-mono"
              />
            </div>
          ))}
          <p className="text-sm text-po-dim">
            {server.missingKeys.length === 1
              ? t(
                  'webDashboard.plugins.external.keyUseOne',
                  'Asked for by the MCP config in {plugin}. Every session that loads {plugin} on this computer can use it.',
                  { plugin },
                )
              : t(
                  'webDashboard.plugins.external.keyUseMany',
                  'Asked for by the MCP config in {plugin}. Every session that loads {plugin} on this computer can use them.',
                  { plugin },
                )}
          </p>
          {error ? (
            <p role="alert" className="text-sm text-po-red">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="px-4 pb-4">
          <Button type="button" disabled={saving} onClick={onCancel}>
            {t('webDashboard.common.cancel', 'Cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={!complete || saving || disabled}>
            {saving ? (
              <Spinner label={t('webDashboard.plugins.external.saving', 'Saving')} className="h-3.5 w-3.5" />
            ) : null}
            {t('webDashboard.plugins.external.saveKey', 'Save')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function SignInScope({
  server,
  targets,
  initial,
  sessionLabel,
  waiting,
  busy,
  onConfirm,
  onCancel,
}: NonNullable<ExternalPluginViewProps['signIn']>) {
  const t = useT();
  const scope = useId();
  const [selected, setTarget] = useState(initial ?? '');
  const choice = targets.find((item) => item.id === selected && !item.unavailable);
  const target = choice?.label ?? '';
  return (
    <div className="flex flex-col gap-3 border-t border-po-border p-4 text-sm">
      {waiting ? (
        <p role="status">
          {t('webDashboard.plugins.signIn.waiting', 'Waiting for {server} sign-in for {target}.', { server, target })}
        </p>
      ) : (
        <>
          <h3 id={scope} className="font-semibold text-po-hi">
            {t('webDashboard.plugins.signIn.where', 'Where should Po save this sign-in?')}
          </h3>
          <RadioGroup disabled={busy} aria-labelledby={scope} value={selected} onValueChange={setTarget}>
            {targets.map(({ id, label, account, unavailable }) => (
              <label
                key={id}
                className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-po-border p-3 has-[[data-state=checked]]:border-po-green has-[[data-state=checked]]:bg-po-tint-green"
              >
                <RadioGroupItem value={id} disabled={unavailable} />
                <span className="wrap-anywhere">
                  <span className="block font-medium text-po-hi">{label}</span>
                  {unavailable ? t('webDashboard.plugins.signIn.unavailable', 'Unavailable') : account}
                </span>
              </label>
            ))}
          </RadioGroup>
          {choice && (
            <p aria-live="polite">
              {choice.id === 'default'
                ? t(
                    'webDashboard.plugins.signIn.shared',
                    'Current and future environments without their own account will share this sign-in. Existing overrides stay in place.',
                  )
                : t(
                    'webDashboard.plugins.signIn.named',
                    'Only {target} will use this sign-in. Other environments keep their accounts.',
                    { target },
                  )}{' '}
              {sessionLabel
                ? t('webDashboard.plugins.signIn.session', 'Your session stays in {sessionLabel}.', { sessionLabel })
                : t('webDashboard.plugins.signIn.noSwitch', 'Your session won’t switch environments.')}
            </p>
          )}
        </>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button className="min-h-11" disabled={busy} onClick={onCancel}>
          {t('webDashboard.plugins.signIn.cancel', 'Cancel')}
        </Button>
        {!waiting && (
          <Button className="min-h-11" variant="primary" disabled={!choice || busy} onClick={() => onConfirm(selected)}>
            {t('webDashboard.plugins.signIn.continue', 'Continue to {server}', { server })}
          </Button>
        )}
      </div>
    </div>
  );
}
