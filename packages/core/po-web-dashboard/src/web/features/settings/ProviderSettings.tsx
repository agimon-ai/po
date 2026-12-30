import { hostRevisionTopic, hubRevision, subscribeHubRevision, useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Badge,
  Button,
  Checkbox,
  ConnectorIcon,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  KebabIcon,
  SearchIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsDescription,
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
  SettingsTitle,
  ProviderLogo,
  Skeleton,
  SparklesIcon,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { AuthMethodType, LoginFlowSnapshot, ProviderAuthSummary } from '../../../types/auth';
import { THINKING_LEVELS, type SettingsModel } from '../../../types/settings';
import { LoginFlowDialog } from '../../components/LoginFlowDialog';
import {
  answerLogin,
  cancelLogin,
  classifyProvider,
  listProviders,
  logoutProvider,
  readLogin,
  readProviderSharing,
  startLogin,
  writeProviderSharing,
  type GatewaySettings,
} from '../../lib/authApi';
import { providerRequestText } from '../../lib/providerRequests';
import type { ProviderTargetMode } from '../../lib/selfHostShell';
import { tierModelRefs } from '../../lib/sessionSelectionApi';
import {
  clearModelOverrides,
  readDefaultThinking,
  readModelOverrides,
  readPinnedModels,
  readModelTiers,
  readSettingsModels,
  writeDefaultThinking,
  writePinnedModels,
} from '../../lib/settingsApi';
import { isConnectedModel } from '../../lib/setupChecklist';
import { useDashboardState } from '../../stores/dashboardStateStore';
import { publishProviderAttention } from '../../stores/providerAttentionStore';
import { teamStore } from '../../stores/teamStore';
import { ModelTiersSection, scopedKey } from './ModelTiers';

/** The auth source Po reports for a credential its own sign-in stored; the only kind sign-out removes. */
const STORED_SOURCE = 'stored';

type Translate = ReturnType<typeof useT>;

function actionLabel(t: Translate, type: AuthMethodType): string {
  return type === 'oauth'
    ? t('webDashboard.settings.providers.action.oauth', 'Sign in')
    : t('webDashboard.settings.providers.action.apiKey', 'Add API key');
}

function methodName(t: Translate, type: AuthMethodType): string {
  return type === 'oauth'
    ? t('webDashboard.settings.providers.method.oauth', 'OAuth')
    : t('webDashboard.settings.providers.method.apiKey', 'an API key');
}

/** Where the credential came from, in words: Po's own store, or the variable that holds the key. */
function ConnectedStatus({
  type,
  source,
  isSignedInWorkerOrigin,
  targetMode,
}: NonNullable<ProviderAuthSummary['authenticated']> & {
  isSignedInWorkerOrigin?: boolean;
  targetMode?: ProviderTargetMode;
}) {
  const t = useT();
  if (source === STORED_SOURCE) {
    if (
      targetMode === 'hosted-org' ||
      ((targetMode === undefined || targetMode === 'local') && isSignedInWorkerOrigin)
    ) {
      return (
        <>
          {t('webDashboard.settings.providers.cloudStored', 'Signed in with {method}, saved in Po Cloud', {
            method: methodName(t, type),
          })}
        </>
      );
    }
    if (targetMode === 'self-host-owner') {
      return (
        <>
          {t('webDashboard.settings.providers.workerStored', 'Signed in with {method}, saved in this Worker', {
            method: methodName(t, type),
          })}
        </>
      );
    }
    return (
      <>
        {t('webDashboard.settings.providers.status.stored', 'Signed in with {method}, saved on this machine', {
          method: methodName(t, type),
        })}
      </>
    );
  }
  if (!source) {
    return (
      <>
        {t('webDashboard.settings.providers.status.signedIn', 'Signed in with {method}', {
          method: methodName(t, type),
        })}
      </>
    );
  }
  return (
    <>
      {t('webDashboard.settings.providers.status.envKey', 'Using the key in')}{' '}
      <code className="font-mono text-po-hi">{source}</code>
    </>
  );
}

function ProviderRequests({
  provider,
  canReauthorize = false,
}: {
  provider: ProviderAuthSummary;
  canReauthorize?: boolean;
}) {
  const t = useT();
  const text = providerRequestText(provider, t);
  if (!text) return null;
  return (
    <SettingsRowDescription className="break-words">
      {text}
      {canReauthorize && provider.poFeatures?.status === 'missing_scope' && (
        <>
          {' '}
          {t(
            'webDashboard.settings.providers.requestAgain',
            'Choose “Sign in again” from the menu to request this access.',
          )}
        </>
      )}
    </SettingsRowDescription>
  );
}

export function ConnectedRow({
  provider,
  busy,
  readOnly = false,
  hostLabel,
  onLogin,
  onLogout,
  sharing,
  onShare,
  isSignedInWorkerOrigin,
  targetMode,
}: {
  isSignedInWorkerOrigin?: boolean;
  targetMode?: ProviderTargetMode;
  provider: ProviderAuthSummary;
  busy: boolean;
  readOnly?: boolean;
  hostLabel?: string;
  onLogin?: (type: AuthMethodType) => void;
  onLogout: () => void;
  sharing?: { shared: boolean | undefined; editable: boolean };
  onShare?: (shared: boolean) => void;
}) {
  const t = useT();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const auth = provider.authenticated;
  if (!auth) return null;
  const primaryMethod = provider.methods.find((method) => method.type === auth.type) ?? provider.methods[0];
  const targetHost = hostLabel ?? t('webDashboard.plugins.thisComputer', 'this computer');

  return (
    <SettingsRow asChild className="gap-x-4 py-4">
      <li
        data-testid={`provider-${provider.id}`}
        data-authenticated={true}
        id={provider.id === 'openai-codex' ? provider.id : undefined}
        tabIndex={-1}
      >
        <div className="flex min-w-0 flex-1 basis-64 items-center gap-3">
          <ProviderLogo id={provider.id} name={provider.name} />
          <SettingsRowText>
            <div className="flex flex-wrap items-center gap-2">
              <SettingsRowTitle>{provider.name}</SettingsRowTitle>
              <Badge tone="green" data-testid={`provider-status-${provider.id}`}>
                {t('webDashboard.settings.providers.connectedBadge', 'Connected')}
              </Badge>
            </div>
            <SettingsRowDescription>
              <ConnectedStatus {...auth} isSignedInWorkerOrigin={isSignedInWorkerOrigin} targetMode={targetMode} />
            </SettingsRowDescription>
            <ProviderRequests
              provider={provider}
              canReauthorize={!readOnly && auth.source === STORED_SOURCE && !!onLogin && !!primaryMethod}
            />
          </SettingsRowText>
        </div>

        <div className="ml-auto flex items-center gap-2">
          {sharing ? (
            <div className="flex flex-col items-end gap-1">
              <div className="flex items-center gap-2">
                <span className="text-sm text-po-dim">{t('webDashboard.settings.providers.share', 'Share')}</span>
                {sharing.shared === undefined ? (
                  <Badge tone="yellow">{t('webDashboard.settings.providers.sharingUnconfirmed', 'Unconfirmed')}</Badge>
                ) : (
                  <span className="inline-flex min-h-11 min-w-11 items-center justify-center">
                    <Switch
                      aria-label={t('webDashboard.settings.providers.shareProvider', 'Share {name}', {
                        name: provider.name,
                      })}
                      checked={sharing.shared}
                      disabled={readOnly || busy || !sharing.editable}
                      onCheckedChange={onShare}
                    />
                  </span>
                )}
              </div>
              {!sharing.editable ? (
                <span className="text-sm text-po-dim">
                  {t('webDashboard.settings.providers.shareElsewhere', 'Change sharing on this computer')}
                </span>
              ) : null}
            </div>
          ) : null}

          {!readOnly && auth.source === STORED_SOURCE ? (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="min-h-11 min-w-11"
                    disabled={busy}
                    data-testid={`provider-actions-${provider.id}`}
                    aria-label={t('webDashboard.settings.providers.rowActions', '{name} actions', {
                      name: provider.name,
                    })}
                  >
                    <KebabIcon aria-hidden className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {onLogin && primaryMethod ? (
                    <>
                      <DropdownMenuItem
                        disabled={busy}
                        onSelect={() => onLogin(primaryMethod.type)}
                        data-testid={`provider-reauth-${provider.id}`}
                      >
                        {t('webDashboard.settings.providers.signInAgain', 'Sign in again')}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={busy}
                    onSelect={() => setConfirmOpen(true)}
                    data-testid={`provider-logout-${provider.id}`}
                  >
                    {t('webDashboard.settings.providers.signOut', 'Sign out')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>
                      {t('webDashboard.settings.providers.signOutConfirmTitle', 'Sign out of {name}?', {
                        name: provider.name,
                      })}
                    </DialogTitle>
                    <DialogDescription>
                      {t(
                        'webDashboard.settings.providers.signOutConfirmBody',
                        'New sessions on {host} will not be able to use {name} until you sign in again.',
                        { host: targetHost, name: provider.name },
                      )}
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setConfirmOpen(false)} className="min-h-11 sm:min-h-8">
                      {t('webDashboard.common.cancel', 'Cancel')}
                    </Button>
                    <Button
                      variant="danger"
                      data-testid={`provider-logout-confirm-${provider.id}`}
                      disabled={busy}
                      onClick={() => {
                        setConfirmOpen(false);
                        onLogout();
                      }}
                      className="min-h-11 sm:min-h-8"
                    >
                      {t('webDashboard.settings.providers.signOut', 'Sign out')}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </>
          ) : auth.source && auth.source !== STORED_SOURCE ? (
            <span className="text-sm text-po-dim">
              {t('webDashboard.settings.providers.fromEnvironment', 'Set by your environment')}
            </span>
          ) : null}
        </div>
      </li>
    </SettingsRow>
  );
}

export function ProviderPeers({ peers, hostLabel }: { peers: GatewaySettings['peers']; hostLabel?: string }) {
  const t = useT();
  const targetHost = hostLabel ?? t('webDashboard.plugins.thisComputer', 'this computer');
  const labels = {
    ok: t('webDashboard.settings.providers.peer.ok', 'Available'),
    unreachable: t('webDashboard.settings.providers.peer.unreachable', 'Unreachable'),
    'no-https': t('webDashboard.settings.providers.peer.noHttps', 'HTTPS required'),
  };
  return (
    <SettingsSection data-testid="provider-peers">
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('webDashboard.settings.providers.peers', 'Peer computers')}</SettingsSectionTitle>
        <SettingsSectionDescription>
          {t(
            'webDashboard.settings.providers.peersDetail',
            'Computers paired with {host} that can use shared chat model providers.',
            { host: targetHost },
          )}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <SettingsCard asChild>
        <ul>
          {peers.map((peer) => {
            const tone = peer.status === 'ok' ? 'green' : peer.status === 'unreachable' ? 'yellow' : 'red';
            return (
              <SettingsRow key={peer.hostId} asChild>
                <li className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Dot tone={tone} />
                    <span className="truncate text-base font-medium text-po-hi">{peer.machineName || peer.hostId}</span>
                  </div>
                  <Badge tone={tone}>{labels[peer.status]}</Badge>
                </li>
              </SettingsRow>
            );
          })}
        </ul>
      </SettingsCard>
    </SettingsSection>
  );
}

export function AvailableRow({
  provider,
  busy,
  readOnly,
  onLogin,
}: {
  provider: ProviderAuthSummary;
  busy: boolean;
  readOnly: boolean;
  onLogin: (type: AuthMethodType) => void;
}) {
  const t = useT();
  return (
    <SettingsRow asChild className="gap-x-4">
      <li
        id={provider.id === 'openai-codex' ? provider.id : undefined}
        tabIndex={-1}
        data-testid={`provider-${provider.id}`}
        data-authenticated={false}
      >
        <div className="flex min-w-0 flex-1 basis-64 items-center gap-3">
          <ProviderLogo id={provider.id} name={provider.name} />
          <SettingsRowText>
            <SettingsRowTitle>{provider.name}</SettingsRowTitle>
            <span data-testid={`provider-status-${provider.id}`} className="sr-only">
              {t('webDashboard.settings.providers.notConnected', 'Not connected')}
            </span>
            <ProviderRequests provider={provider} />
          </SettingsRowText>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {provider.methods.length === 0 ? (
            <span className="text-sm text-po-dim">
              {t('webDashboard.settings.providers.readsEnvironment', 'Reads credentials from your environment')}
            </span>
          ) : readOnly ? null : (
            provider.methods.map((method) => (
              <Button
                key={method.type}
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-8"
                data-testid={`provider-login-${method.type}-${provider.id}`}
                title={method.label}
                disabled={busy}
                onClick={() => onLogin(method.type)}
              >
                {actionLabel(t, method.type)}
              </Button>
            ))
          )}
        </div>
      </li>
    </SettingsRow>
  );
}

type SectionProps = {
  revision: unknown;
  readOnly?: boolean;
  hostLabel?: string;
  onStatus?: (status?: number) => void;
  /** Read and write this workspace's model settings instead of the host's. */
  workspaceId?: string;
  /** Called after a change saves, so a workspace page can refresh which settings it overrides. */
  onSaved?: () => void;
};

function ReadError({ error, title, retry }: { error: string; title?: string; retry: () => void }) {
  const t = useT();
  return error ? (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-po-edge-red bg-po-tint-red px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {title ? <span className="text-sm font-semibold text-po-hi">{title}</span> : null}
        <span className="text-sm text-po-dim">{error}</span>
      </div>
      <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={retry}>
        {t('webDashboard.settings.providers.tryAgain', 'Try again')}
      </Button>
    </div>
  ) : null;
}

/** Select values must be non-empty, so clearing the level goes through this sentinel. */
const MODEL_THINKING = 'model-default';

/** The thinking level new sessions start at; each model clamps it to what it supports. */
export function DefaultThinkingSection({ revision, readOnly, onStatus, workspaceId, onSaved }: SectionProps) {
  const t = useT();
  // undefined until read; a host without the route (hosted Po) never shows the section.
  const [thinking, setThinking] = useDashboardState<string | null | undefined>(
    scopedKey('providers/default-thinking', workspaceId),
    undefined,
  );
  const [saving, setSaving] = useDashboardState(scopedKey('providers/default-thinking/saving', workspaceId), false);
  const [error, setError] = useDashboardState(scopedKey('providers/default-thinking/error', workspaceId), '');
  const [attempt, setAttempt] = useState(0);
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  useEffect(() => {
    let stopped = false;
    setReading(true);
    void readDefaultThinking(workspaceId).then((result) => {
      if (stopped) return;
      setReading(false);
      if (result.ok) {
        setThinking(result.thinking);
        setReadError('');
      } else {
        onStatus?.(result.status);
        if (result.status === 404) setThinking(undefined);
        setReadError(result.status === 404 ? '' : result.error);
      }
    });
    return () => {
      stopped = true;
    };
  }, [revision, attempt, setThinking, onStatus, workspaceId]);
  const retry = () => setAttempt((value) => value + 1);
  const disabled = readOnly || saving || reading || Boolean(readError);
  if (thinking === undefined && !readError) return null;
  const choose = async (next: string): Promise<void> => {
    if (disabled) return;
    setSaving(true);
    const result = await writeDefaultThinking(next === MODEL_THINKING ? null : next, workspaceId);
    setSaving(false);
    if (result.ok) {
      setThinking(result.thinking);
      setError('');
      onSaved?.();
    } else {
      onStatus?.(result.status);
      setError(result.error);
    }
  };
  return (
    <SettingsSection data-testid="provider-default-thinking">
      <SettingsCard>
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>
              {t('webDashboard.settings.providers.defaultThinking', 'Default thinking effort')}
            </SettingsRowTitle>
            <SettingsRowDescription>
              {t(
                'webDashboard.settings.providers.defaultThinkingDetail',
                'New sessions start at this effort. Models without it use their closest level, and anyone can change it for their own session.',
              )}
            </SettingsRowDescription>
          </SettingsRowText>
          <Select value={thinking ?? MODEL_THINKING} disabled={disabled} onValueChange={(next) => void choose(next)}>
            <SelectTrigger
              aria-label={t('webDashboard.settings.providers.defaultThinking', 'Default thinking effort')}
              data-testid="provider-default-thinking-select"
              className="min-h-11 w-full sm:min-h-8 sm:w-64"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={MODEL_THINKING}>
                {t('webDashboard.settings.providers.defaultThinkingUnset', 'Model default')}
              </SelectItem>
              {THINKING_LEVELS.map((level) => (
                <SelectItem key={level} value={level}>
                  {level}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsCard>
      <ReadError error={readError} retry={retry} />
      {error ? (
        <p role="alert" className="text-sm text-po-red">
          {error}
        </p>
      ) : null}
    </SettingsSection>
  );
}

/**
 * The models every model picker on this host lists first, in the order they were pinned. A pin whose
 * provider is no longer connected stays listed here, ticked, so it can be removed; pickers hide it.
 */
export function PinnedModelsSection({ revision, readOnly, onStatus, workspaceId, onSaved }: SectionProps) {
  const t = useT();
  const [models, setModels] = useDashboardState<readonly SettingsModel[]>('providers/pinned-models/options', []);
  const [pinned, setPinned] = useDashboardState<readonly string[]>(
    scopedKey('providers/pinned-models', workspaceId),
    [],
  );
  const [saving, setSaving] = useDashboardState(scopedKey('providers/pinned-models/saving', workspaceId), false);
  const [error, setError] = useDashboardState(scopedKey('providers/pinned-models/error', workspaceId), '');
  const [filter, setFilter] = useDashboardState('providers/pinned-models/filter', '');
  const [tierRefs, setTierRefs] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    void readModelTiers(workspaceId).then((result) => {
      if (current) setTierRefs(result.ok ? tierModelRefs(result.tiers) : []);
    });
    return () => {
      current = false;
    };
  }, [workspaceId, revision]);
  const [attempt, setAttempt] = useState(0);
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [readingCatalog, setReadingCatalog] = useState(false);
  useEffect(() => {
    let stopped = false;
    setReadingCatalog(true);
    void readSettingsModels().then((result) => {
      if (stopped) return;
      setReadingCatalog(false);
      if (result.ok) {
        setModels(result.models);
        setCatalogError('');
      } else {
        onStatus?.(result.status);
        setCatalogError(result.error);
      }
    });
    return () => {
      stopped = true;
    };
  }, [revision, attempt, setModels, onStatus]);
  useEffect(() => {
    let stopped = false;
    setReading(true);
    void readPinnedModels(workspaceId).then((result) => {
      if (stopped) return;
      setReading(false);
      if (result.ok) {
        setPinned(result.models);
        setReadError('');
      } else {
        onStatus?.(result.status);
        setReadError(result.error);
      }
    });
    return () => {
      stopped = true;
    };
  }, [revision, attempt, setPinned, onStatus, workspaceId]);
  const retry = () => setAttempt((value) => value + 1);
  const disabled = readOnly || saving || reading || Boolean(readError) || readingCatalog || Boolean(catalogError);
  const offered = new Set(models.map((entry) => entry.value));
  const disconnected = pinned.filter((ref) => !offered.has(ref));
  if (models.length === 0 && disconnected.length === 0 && !readError && !catalogError) return null;
  const toggle = async (ref: string, on: boolean): Promise<void> => {
    if (disabled) return;
    setSaving(true);
    const result = await writePinnedModels(
      on ? [...pinned, ref] : pinned.filter((entry) => entry !== ref),
      workspaceId,
    );
    setSaving(false);
    if (result.ok) {
      setPinned(result.models);
      setError('');
      onSaved?.();
    } else {
      onStatus?.(result.status);
      setError(result.error);
    }
  };
  const query = filter.trim().toLowerCase();
  const rows: { group: string; ref: string; label: string; connected: boolean }[] = [
    ...disconnected.map((ref) => ({
      group:
        catalogError || readingCatalog
          ? t('webDashboard.settings.providers.pinConnectionUnconfirmed', 'Saved pin (catalog unavailable)')
          : t('webDashboard.settings.providers.pinnedNotConnected', 'Not connected'),
      ref,
      label: ref,
      connected: false,
    })),
    ...models.map((entry) => ({ group: entry.group, ref: entry.value, label: entry.label, connected: true })),
  ].filter((row) => !query || `${row.group} ${row.label} ${row.ref}`.toLowerCase().includes(query));
  const preferred = new Set([...pinned, ...tierRefs]);
  const main = rows.filter((entry) => preferred.has(entry.ref));
  const others = rows.filter((entry) => !preferred.has(entry.ref));
  const row = (entry: (typeof rows)[number], index: number, group: typeof rows) => (
    <li key={entry.ref} className="flex flex-col">
      {index === 0 || group[index - 1]?.group !== entry.group ? (
        <span className="sticky top-0 z-10 bg-po-panel px-5 pt-3 pb-1.5 text-sm font-medium text-po-dim">
          {entry.group}
        </span>
      ) : null}
      <label
        data-testid={`provider-pinned-${entry.ref}`}
        className="flex min-h-11 cursor-pointer items-center gap-3 px-5 py-2 text-base text-po-hi transition-colors hover:bg-po-deep has-[button:disabled]:cursor-default"
      >
        <Checkbox
          checked={pinned.includes(entry.ref)}
          disabled={disabled}
          onCheckedChange={(on) => void toggle(entry.ref, on === true)}
        />
        <span className={entry.connected ? 'min-w-0 truncate' : 'min-w-0 truncate font-mono text-sm text-po-dim'}>
          {entry.label}
        </span>
      </label>
    </li>
  );
  return (
    <SettingsSection data-testid="provider-pinned-models">
      <SettingsSectionHeader>
        <SettingsSectionTitle>
          {t('webDashboard.settings.providers.pinnedModels', 'Pinned models')}
        </SettingsSectionTitle>
        <span className="text-sm text-po-dim">
          {t('webDashboard.settings.providers.pinnedCount', '{count} pinned', { count: pinned.length })}
        </span>
      </SettingsSectionHeader>
      <SettingsSectionDescription>
        {t(
          'webDashboard.settings.providers.pinnedModelsDetail',
          'Pinned models come first whenever you pick a model for a session.',
        )}
      </SettingsSectionDescription>
      {catalogError ? (
        <ReadError
          title={t('webDashboard.settings.providers.catalogUnavailableTitle', 'Could not load model catalog')}
          error={`${t(
            'webDashboard.settings.providers.catalogUnavailableBody',
            'Pinned models below are shown from your saved list. Connection status could not be checked.',
          )} (${catalogError})`}
          retry={retry}
        />
      ) : null}
      {!catalogError && readError ? <ReadError error={readError} retry={retry} /> : null}
      <label className="flex min-h-11 items-center gap-2.5 rounded-lg border border-po-border bg-po-panel px-3.5 transition-colors focus-within:border-po-green/60">
        <SearchIcon className="size-4 shrink-0 text-po-faint" />
        <Input
          variant="bare"
          data-testid="provider-pinned-filter"
          value={filter}
          placeholder={t('webDashboard.settings.providers.pinnedSearch', 'Search models')}
          aria-label={t('webDashboard.settings.providers.pinnedSearch', 'Search models')}
          onChange={(event) => setFilter(event.target.value)}
          className="flex-1"
        />
      </label>
      {rows.length > 0 ? (
        <SettingsCard asChild className="max-h-96 overflow-y-auto divide-y-0 py-1">
          <div>
            <ul>{main.map(row)}</ul>
            {query ? (
              <ul>{others.map(row)}</ul>
            ) : (
              others.length > 0 && (
                <details>
                  <summary className="cursor-pointer px-5 py-3 text-sm font-medium text-po-text">
                    {t('webDashboard.selection.otherModels', 'Other models ({count})', { count: others.length })}
                  </summary>
                  <ul>{others.map(row)}</ul>
                </details>
              )
            )}
          </div>
        </SettingsCard>
      ) : (
        <p className="text-sm text-po-dim">
          {t('webDashboard.settings.providers.pinnedNoMatch', 'No model matches "{filter}".', { filter })}
        </p>
      )}
      {error ? (
        <p role="alert" className="text-sm text-po-red">
          {error}
        </p>
      ) : null}
    </SettingsSection>
  );
}

/**
 * Which model settings a workspace sets for itself. Every field it leaves alone follows the host, and
 * "Use host settings" drops the workspace's own values so it follows the host again.
 */
export function WorkspaceModelOverrides({
  workspaceId,
  revision,
  readOnly,
  hostLabel,
  workspaceName,
  onReset,
}: {
  workspaceId: string;
  revision: unknown;
  readOnly?: boolean;
  hostLabel?: string;
  workspaceName?: string;
  onReset: () => void;
}) {
  const t = useT();
  const [fields, setFields] = useState<readonly string[]>();
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let stopped = false;
    void readModelOverrides(workspaceId).then((result) => {
      if (stopped) return;
      setFields(result.ok ? result.fields : undefined);
    });
    return () => {
      stopped = true;
    };
  }, [workspaceId, revision]);
  const reset = async (): Promise<void> => {
    if (readOnly || resetting) return;
    setResetting(true);
    setError('');
    const result = await clearModelOverrides(workspaceId);
    setResetting(false);
    if (result.ok) {
      setFields(result.fields);
      onReset();
    } else
      setError(
        t(
          'webDashboard.settings.providers.workspaceModelsResetFailed',
          'Couldn’t switch back to the host settings. Try again.',
        ),
      );
  };
  const names = {
    host: hostLabel ?? t('webDashboard.settings.providers.thisHost', 'this host'),
    workspace: workspaceName ?? t('webDashboard.settings.providers.thisWorkspace', 'This workspace'),
  };
  const overriding = fields !== undefined && fields.length > 0;
  return (
    <SettingsNote data-testid="workspace-model-overrides">
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {overriding
            ? t(
                'webDashboard.settings.providers.workspaceModelsOverriding',
                '{workspace} uses its own model settings. Anything not changed here follows {host}.',
                names,
              )
            : t(
                'webDashboard.settings.providers.workspaceModelsFollowing',
                '{workspace} follows the model settings on {host}. Changes here apply only to {workspace}.',
                names,
              )}
        </span>
        {overriding ? (
          <Button
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={readOnly || resetting}
            data-testid="workspace-model-overrides-reset"
            onClick={() => void reset()}
          >
            {t('webDashboard.settings.providers.useHostSettings', 'Use host settings')}
          </Button>
        ) : null}
      </span>
      {error ? (
        <span role="alert" className="block text-po-red">
          {error}
        </span>
      ) : null}
    </SettingsNote>
  );
}

/**
 * The providers page: what Po can sign in to on the hub's machine, and
 * whether it has. A login runs on the hub; this page reads its flow on changes and
 * relays the one question it may ask.
 */
export interface ProviderSettingsProps {
  isSignedInWorkerOrigin?: boolean;
  targetMode?: ProviderTargetMode;
  targetOrgName?: string;
  hostLabel?: string;
  workspaceName?: string;
  /** The workspace AI page: the Models tab alone, with no Providers tab to connect from. */
  modelsOnly?: boolean;
  /** Where the models-only page sends someone who still needs to connect a provider. */
  onOpenProviders?: () => void;
  /** With modelsOnly, the workspace whose own model settings the page edits over the host's. */
  workspaceId?: string;
}

export function ProviderSettings({
  isSignedInWorkerOrigin = false,
  targetMode = 'local',
  targetOrgName,
  hostLabel: hostLabelProp,
  workspaceName,
  modelsOnly = false,
  onOpenProviders,
  workspaceId: workspaceIdProp,
}: ProviderSettingsProps = {}) {
  const t = useT();
  const revisionTopic = hostRevisionTopic('providers');
  const hostRevision = useSyncExternalStore(
    (listener) => subscribeHubRevision(revisionTopic, listener),
    () => hubRevision(revisionTopic),
  );
  const workspaceId = modelsOnly ? workspaceIdProp : undefined;
  // Bumped after a workspace change saves or resets, so overrides and sections read again.
  const [localRevision, setLocalRevision] = useState(0);
  const revision = `${String(hostRevision)}:${localRevision}`;
  const modelsSaved = workspaceId ? () => setLocalRevision((value) => value + 1) : undefined;
  const [providers, setProviders] = useDashboardState<ProviderAuthSummary[] | null>('providers/list', null);
  const [error, setError] = useDashboardState('providers/error', '');
  const [flow, setFlow, flowState] = useDashboardState<LoginFlowSnapshot | null>('providers/flow', null);
  const [busyId, setBusyId, busyState] = useDashboardState<string | null>('providers/busy', null);
  const [filter, setFilter] = useDashboardState('providers/filter', '');
  const [sharing, setSharing] = useDashboardState<GatewaySettings | null>('providers/sharing', null);
  const [sharingReadState, setSharingReadState] = useState('');
  const [sharingWriteState, setSharingWriteState] = useState<{
    id: string;
    shared?: boolean | undefined;
    error: string;
    retryOff: boolean;
  }>();
  const [statusError, setStatusError] = useState<string>();
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState('');
  const teamClient = useStore(teamStore, (state) => state.client);
  const [role, setRole] = useState<'loading' | 'can-manage' | 'member' | 'unknown'>('loading');
  const [roleAttempt, setRoleAttempt] = useState(0);
  const [forbidden, setForbidden] = useState(false);
  // Models first; a link to a provider row (#chat-models, #openai-codex, #po-features) opens Connections.
  const [tab, setTab] = useDashboardState<'models' | 'connections'>('providers/tab', 'models');

  useEffect(() => {
    if (targetMode !== 'hosted-org') return;
    let stopped = false;
    setRole(teamClient ? 'loading' : 'unknown');
    if (teamClient)
      void teamClient.read().then(
        (team) => {
          if (!stopped)
            setRole(
              team.role === 'owner' || team.role === 'admin'
                ? 'can-manage'
                : team.role === 'member'
                  ? 'member'
                  : 'unknown',
            );
        },
        () => {
          if (!stopped) setRole('unknown');
        },
      );
    return () => {
      stopped = true;
    };
  }, [targetMode, teamClient, roleAttempt, targetOrgName]);

  const onStatus = useCallback(
    (status?: number) => {
      if (targetMode !== 'hosted-org' || status !== 403) return;
      setForbidden(true);
      setRoleAttempt((value) => value + 1);
    },
    [targetMode],
  );

  const readOnly =
    targetMode === 'unresolved' ||
    (targetMode === 'hosted-org' && (forbidden || role !== 'can-manage')) ||
    Boolean(listError) ||
    listing;

  const reloadSharing = useCallback(async () => {
    const result = await readProviderSharing();
    if ('settings' in result) {
      setSharing(result.settings);
      setSharingReadState('');
      return result.settings;
    }
    onStatus(result.status);
    if (result.error === 'not-installed') setSharing(null);
    setSharingReadState(result.error === 'not-installed' ? '' : result.error);
    return undefined;
  }, [setSharing, onStatus]);

  useEffect(() => {
    void reloadSharing();
  }, [reloadSharing, revision]);

  const share = async (providerId: string, shared: boolean): Promise<void> => {
    if (readOnly || sharing?.editable !== true || busyState.state !== null) return;
    setBusyId(providerId);
    const result = await writeProviderSharing(providerId, shared);
    if ('error' in result) {
      onStatus(result.status);
      if (!shared) {
        if (result.code === 'consent_not_saved') {
          setSharingWriteState({ id: providerId, shared: false, error: result.error, retryOff: true });
        } else {
          const checked = await reloadSharing();
          const confirmed = checked?.providers.find((entry) => entry.id === providerId)?.shared;
          setSharingWriteState({
            id: providerId,
            shared: confirmed,
            retryOff: true,
            error:
              confirmed === false
                ? t(
                    'webDashboard.settings.providers.unshareNotConfirmed',
                    'Sharing is off now; Po could not confirm the setting was saved.',
                  )
                : result.error,
          });
        }
      } else {
        setSharingWriteState({
          id: providerId,
          shared: sharing.providers.find((entry) => entry.id === providerId)?.shared,
          error: result.error,
          retryOff: false,
        });
      }
    } else {
      await reloadSharing();
      setSharingWriteState(undefined);
    }
    setBusyId(null);
  };

  const reload = useCallback(async (): Promise<void> => {
    setListing(true);
    const result = await listProviders();
    setListing(false);
    if ('providers' in result) {
      setProviders(result.providers);
      publishProviderAttention(result.providers);
      setListError('');
    } else {
      onStatus(result.status);
      setListError(result.error);
    }
  }, [setProviders, onStatus]);

  useEffect(() => {
    void reload();
  }, [reload, revision]);

  const focusedAnchor = useRef<string | null>(null);
  // Defer anchor scroll + focus ring until providers settle, respecting reduced motion.
  useEffect(() => {
    if (typeof window === 'undefined' || providers === null) return;
    const hash = window.location.hash.replace(/^#/, '');
    if (hash !== 'model-tiers' && hash !== 'po-features' && hash !== 'openai-codex' && hash !== 'chat-models') return;
    if (focusedAnchor.current === hash) return;
    const targetTab = hash === 'model-tiers' ? 'models' : 'connections';
    if (tab !== targetTab) {
      setTab(targetTab);
      return;
    }
    const target =
      document.getElementById(hash === 'po-features' ? 'openai-codex' : hash) ?? document.getElementById('chat-models');
    if (!target) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    focusedAnchor.current = hash;
    target.focus({ preventScroll: true });
    // Runs once providers settle and once more after the link opens Connections; later tab switches do not scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers !== null, tab === 'connections']);

  // Push-capable hubs refresh on revisions; HTTP-only hosts admit polling for the active flow.
  // Once it settles, re-read the provider list so its chip reflects the outcome.
  const flowId = flow?.id;
  const running = flow?.status === 'running';
  const pollIntervalMs = flow?.pollIntervalMs;
  useEffect(() => {
    if (flowId === undefined || !running || busyId !== null || statusError) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fetchFlow = async (): Promise<void> => {
      const result = await readLogin(flowId);
      if (stopped || flowState.state?.id !== flowId || flowState.state.status !== 'running') return;
      if ('error' in result) {
        onStatus(result.status);
        setStatusError(result.error);
        return;
      }
      setFlow(result.flow);
      if (result.flow.status !== 'running') {
        void reload();
        return;
      }
      if (pollIntervalMs !== undefined && pollIntervalMs > 0)
        timer = setTimeout(() => void fetchFlow(), pollIntervalMs);
    };
    void fetchFlow();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [flowId, running, pollIntervalMs, flowState, reload, setFlow, revision, busyId, statusError, onStatus]);

  const begin = async (providerId: string, type: AuthMethodType): Promise<void> => {
    if (readOnly || busyState.state !== null || flowState.state?.status === 'running') return;
    setBusyId(providerId);
    const result = await startLogin(providerId, type);
    setBusyId(null);
    if ('flow' in result) {
      setFlow(result.flow);
      setStatusError(undefined);
    } else {
      onStatus(result.status);
      setError(result.error);
    }
  };

  const retryStatus = async (): Promise<void> => {
    if (!flow || busyState.state !== null) return;
    setBusyId(flow.providerId);
    const result = await readLogin(flow.id);
    if ('flow' in result) {
      setFlow(result.flow);
      setStatusError(undefined);
      if (result.flow.status !== 'running') void reload();
    } else {
      onStatus(result.status);
      setStatusError(result.error);
    }
    setBusyId(null);
  };

  const answer = async (promptId: string, value: string): Promise<void> => {
    if (!flow || readOnly || busyState.state !== null || statusError) return;
    setBusyId(flow.providerId);
    const result = await answerLogin(flow.id, promptId, value);
    if ('error' in result) onStatus(result.status);
    const latest = await readLogin(flow.id);
    if ('flow' in latest) {
      setFlow(latest.flow);
      if ('error' in result && latest.flow.prompt?.id === promptId) setStatusError(result.error);
      if (latest.flow.status !== 'running') void reload();
    } else {
      if ('flow' in result) setFlow(result.flow);
      onStatus(latest.status);
      setStatusError(latest.error);
    }
    setBusyId(null);
  };

  const cancel = async (): Promise<void> => {
    if (!flow || readOnly || busyState.state !== null) return;
    setBusyId(flow.providerId);
    const result = await cancelLogin(flow.id);
    if ('flow' in result) {
      setFlow(result.flow);
      setStatusError(undefined);
      void reload();
    } else {
      onStatus(result.status);
      setStatusError(result.error);
    }
    setBusyId(null);
  };

  const signOut = async (providerId: string): Promise<void> => {
    if (readOnly || busyState.state !== null) return;
    setBusyId(providerId);
    const result = await logoutProvider(providerId);
    if ('error' in result) {
      onStatus(result.status);
      setError(result.error);
    } else await reload();
    setBusyId(null);
  };

  const isCloudOrg = targetMode === 'hosted-org' || (targetMode === 'local' && isSignedInWorkerOrigin);
  const hostLabel = isCloudOrg
    ? targetOrgName || t('webDashboard.settings.providers.thisOrganization', 'this organization')
    : targetMode === 'self-host-owner'
      ? hostLabelProp || t('webDashboard.settings.providers.thisWorker', 'this Worker')
      : hostLabelProp || t('webDashboard.plugins.thisComputer', 'this computer');

  const scopeBadgeLabel = isCloudOrg
    ? t('webDashboard.settings.providers.scopeOrg', 'Organization: {org}', { org: hostLabel })
    : t('webDashboard.settings.providers.scopeHost', 'Applies to {host}', { host: hostLabel });

  const storageDisclosure = isCloudOrg
    ? t('webDashboard.settings.providers.storageCloud', 'Credentials are stored in Po Cloud for this organization.')
    : targetMode === 'self-host-owner'
      ? t('webDashboard.settings.providers.storageWorker', 'Credentials are stored in this Worker.')
      : t('webDashboard.settings.providers.storageLocal', 'Credentials stay on this computer.');

  const needle = filter.trim().toLowerCase();
  const models = (providers ?? []).filter((provider) => provider.kind !== 'po-feature');
  const connected = models.filter(isConnectedModel);
  const availableAll = models.filter((provider) => !isConnectedModel(provider));
  const available = availableAll.filter((provider) => `${provider.name} ${provider.id}`.toLowerCase().includes(needle));
  const busy = readOnly || busyId !== null || running;
  const needsConnection = models.length > 0 && connected.length === 0;

  const modelsBody =
    connected.length === 0 ? (
      <EmptyState
        data-testid="provider-models-empty"
        icon={<SparklesIcon />}
        title={t('webDashboard.settings.providers.modelsEmpty', 'No models available yet')}
        description={t(
          'webDashboard.settings.providers.modelsEmptyDetail',
          'Connect a provider with a sign-in or an API key, then choose your default model, tiers and pinned models here.',
        )}
        action={
          modelsOnly && onOpenProviders === undefined
            ? undefined
            : {
                label: t('webDashboard.settings.providers.connectProvider', 'Connect a provider'),
                onAction: () => (modelsOnly ? onOpenProviders?.() : setTab('connections')),
              }
        }
      />
    ) : (
      <>
        <DefaultThinkingSection
          revision={revision}
          readOnly={readOnly}
          onStatus={onStatus}
          workspaceId={workspaceId}
          onSaved={modelsSaved}
        />
        <ModelTiersSection revision={revision} readOnly={readOnly} workspaceId={workspaceId} onSaved={modelsSaved} />
        <PinnedModelsSection
          revision={revision}
          readOnly={readOnly}
          onStatus={onStatus}
          workspaceId={workspaceId}
          onSaved={modelsSaved}
        />
      </>
    );

  return (
    <SettingsPage data-testid="provider-settings">
      <SettingsHeader>
        <div className="flex flex-wrap items-center gap-2">
          <SettingsTitle>{t('webDashboard.settings.providers.title', 'AI')}</SettingsTitle>
          <Badge tone="neutral">{scopeBadgeLabel}</Badge>
        </div>
        <SettingsDescription>
          {modelsOnly
            ? t(
                'webDashboard.settings.providers.modelsOnlyDescription',
                'Choose the models sessions use. Connect providers on the host AI page.',
              )
            : storageDisclosure}
        </SettingsDescription>
        {workspaceId ? (
          <WorkspaceModelOverrides
            workspaceId={workspaceId}
            revision={revision}
            readOnly={readOnly}
            hostLabel={hostLabel}
            workspaceName={workspaceName}
            onReset={() => setLocalRevision((value) => value + 1)}
          />
        ) : workspaceName ? (
          <SettingsNote>
            {modelsOnly
              ? t(
                  'webDashboard.settings.providers.workspaceModelsNote',
                  'These model settings apply to every workspace on {host}, not only {workspace}.',
                  { host: hostLabel, workspace: workspaceName },
                )
              : t(
                  'webDashboard.settings.providers.workspaceScopeNote',
                  'These sign-ins apply to every workspace on {host}, not only {workspace}.',
                  { host: hostLabel, workspace: workspaceName },
                )}
          </SettingsNote>
        ) : null}
      </SettingsHeader>

      {targetMode === 'unresolved' || (targetMode === 'hosted-org' && role === 'loading') ? (
        <div
          role="status"
          data-testid="provider-role-loading"
          className="flex items-center gap-2 rounded-lg border border-po-border bg-po-panel px-4 py-3 text-sm text-po-dim"
        >
          {t(
            'webDashboard.settings.providers.roleLoading',
            'Checking organization permissions. Editing stays paused until your role loads.',
          )}
        </div>
      ) : null}

      {targetMode === 'hosted-org' && (forbidden || role === 'member' || role === 'unknown') ? (
        <div
          role="status"
          data-testid="provider-role-readonly"
          className="flex items-center gap-2 rounded-lg border border-po-border bg-po-panel px-4 py-3 text-sm text-po-dim"
        >
          {t(
            'webDashboard.settings.providers.roleReadOnly',
            'Only organization owners and admins can change providers for {host}. You can view what is connected.',
            { host: hostLabel },
          )}
        </div>
      ) : null}

      {providers && listError ? (
        <div
          role="alert"
          data-testid="provider-refresh-stale"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-po-edge-yellow bg-po-tint-yellow px-4 py-3"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-yellow" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-semibold text-po-hi">
                {t('webDashboard.settings.providers.staleTitle', 'Showing last known provider status')}
              </span>
              <span className="text-sm text-po-dim">
                {t(
                  'webDashboard.settings.providers.staleBody',
                  'Po could not refresh providers from {host}. Editing is paused until status refreshes.',
                  { host: hostLabel },
                )}{' '}
                {listError}
              </span>
            </div>
          </div>
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => void reload()}>
            {t('webDashboard.settings.providers.tryAgain', 'Try again')}
          </Button>
        </div>
      ) : null}

      {providers && error ? (
        <p data-testid="provider-settings-error" role="alert" className="text-sm leading-relaxed text-po-red">
          {error}
        </p>
      ) : null}

      {sharingReadState ? <ReadError error={sharingReadState} retry={() => void reloadSharing()} /> : null}

      {sharingWriteState ? (
        <div
          role="alert"
          data-testid="provider-sharing-error"
          className={
            sharingWriteState.retryOff && sharingWriteState.shared === false
              ? 'flex flex-wrap items-center justify-between gap-3 rounded-lg border border-po-edge-yellow bg-po-tint-yellow px-4 py-3'
              : 'flex flex-wrap items-center justify-between gap-3 rounded-lg border border-po-edge-red bg-po-tint-red px-4 py-3'
          }
        >
          <span className="min-w-0 flex-1 text-sm text-po-hi">{sharingWriteState.error}</span>
          {sharingWriteState.retryOff ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="provider-unshare-retry"
              className="min-h-11 sm:min-h-8"
              disabled={busy}
              onClick={() => void share(sharingWriteState.id, false)}
            >
              {t('webDashboard.settings.providers.tryAgain', 'Try again')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {providers === null && !listError ? (
        <div className="flex flex-col gap-3" aria-busy="true">
          <Skeleton className="h-32 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
      ) : null}

      {providers === null && listError ? (
        <EmptyState
          data-testid="provider-list-error"
          icon={<ConnectorIcon />}
          title={t('webDashboard.settings.providers.unavailable', 'Could not load providers')}
          description={t(
            'webDashboard.settings.providers.unavailableDetail',
            'Po could not reach the host for provider status.',
          )}
          action={{
            label: t('webDashboard.settings.providers.tryAgain', 'Try again'),
            onAction: () => void reload(),
          }}
        >
          <p className="text-sm break-words text-po-faint">{listError}</p>
        </EmptyState>
      ) : null}

      {providers !== null && modelsOnly ? (
        <div className="flex flex-col gap-8" data-testid="provider-models-tab">
          {modelsBody}
        </div>
      ) : null}

      {providers !== null && !modelsOnly ? (
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value === 'connections' ? 'connections' : 'models')}
          className="flex min-w-0 flex-col gap-6"
        >
          <TabsList
            aria-label={t('webDashboard.settings.providers.tabs', 'Provider sections')}
            className="gap-2 self-start"
            data-testid="provider-tabs"
          >
            <TabsTrigger
              value="models"
              data-testid="provider-tab-models"
              className="h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium"
            >
              {t('webDashboard.settings.providers.tabModels', 'Models')}
            </TabsTrigger>
            <TabsTrigger
              value="connections"
              data-testid="provider-tab-connections"
              className="h-8 gap-2 rounded-md px-3 text-po-hi data-[state=active]:font-medium"
            >
              {t('webDashboard.settings.providers.tabProviders', 'Providers')}
              {needsConnection ? (
                <>
                  <Dot tone="yellow" size="md" data-testid="provider-tab-attention" />
                  <span className="sr-only">{t('webDashboard.settings.providers.actionNeeded', 'Action needed')}</span>
                </>
              ) : null}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="models" className="flex flex-col gap-8" data-testid="provider-models-tab">
            {modelsBody}
          </TabsContent>

          <TabsContent value="connections" className="flex flex-col gap-8" data-testid="provider-connections-tab">
            <SettingsSection id="chat-models" tabIndex={-1} data-testid="provider-chat-models">
              <SettingsSectionHeader>
                <SettingsSectionTitle>
                  {t('webDashboard.settings.providers.chatModelsTitle', 'Chat model providers')}
                </SettingsSectionTitle>
                <SettingsSectionDescription>
                  {t(
                    'webDashboard.settings.providers.chatModelsDetail',
                    'Connect providers that supply chat models for your sessions on {host}.',
                    { host: hostLabel },
                  )}
                </SettingsSectionDescription>
              </SettingsSectionHeader>

              {models.length === 0 ? (
                <EmptyState
                  data-testid="provider-list-empty"
                  icon={<ConnectorIcon />}
                  title={t('webDashboard.settings.providers.empty', 'No providers to connect')}
                  description={
                    isCloudOrg
                      ? t(
                          'webDashboard.settings.providers.cloudEmptyDetail',
                          'No model providers are available for this org yet.',
                        )
                      : t(
                          'webDashboard.settings.providers.emptyDetail',
                          "Po hasn't offered any model providers on this machine yet.",
                        )
                  }
                />
              ) : (
                <>
                  {connected.length > 0 ? (
                    <SettingsCard asChild>
                      <ul>
                        {connected.map((provider) => (
                          <ConnectedRow
                            key={provider.id}
                            isSignedInWorkerOrigin={isSignedInWorkerOrigin}
                            targetMode={targetMode}
                            provider={provider}
                            hostLabel={hostLabel}
                            busy={busy || busyId === provider.id}
                            readOnly={readOnly}
                            onLogin={(type) => void begin(provider.id, type)}
                            onLogout={() => void signOut(provider.id)}
                            sharing={
                              sharing
                                ? {
                                    shared:
                                      sharingWriteState?.id === provider.id && sharingWriteState.retryOff
                                        ? sharingWriteState.shared
                                        : (sharing.providers.find((entry) => entry.id === provider.id)?.shared ??
                                          false),
                                    editable: sharing.editable === true && !sharingReadState,
                                  }
                                : undefined
                            }
                            onShare={(shared) => void share(provider.id, shared)}
                          />
                        ))}
                      </ul>
                    </SettingsCard>
                  ) : (
                    <div
                      role="status"
                      data-testid="provider-zero-connected"
                      className="rounded-lg border border-po-border bg-po-panel px-4 py-3 text-sm text-po-dim"
                    >
                      {t(
                        'webDashboard.settings.providers.zeroConnectedNote',
                        'No chat model providers connected yet. Connect one below to start chatting.',
                      )}
                    </div>
                  )}

                  <div className="flex flex-col gap-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-base font-semibold text-po-hi">
                        {t('webDashboard.settings.providers.addProvider', 'Add a provider')}
                      </span>
                      <span className="text-sm text-po-dim">
                        {t('webDashboard.settings.providers.connectedCount', '{connected} of {total} connected', {
                          connected: connected.length,
                          total: models.length,
                        })}
                      </span>
                    </div>

                    {availableAll.length > 0 ? (
                      <label className="flex min-h-11 items-center gap-2.5 rounded-lg border border-po-border bg-po-panel px-3.5 transition-colors focus-within:border-po-green/60">
                        <SearchIcon className="size-4 shrink-0 text-po-faint" />
                        <Input
                          variant="bare"
                          data-testid="provider-filter"
                          value={filter}
                          placeholder={t('webDashboard.settings.providers.search', 'Search providers')}
                          aria-label={t('webDashboard.settings.providers.search', 'Search providers')}
                          onChange={(event) => setFilter(event.target.value)}
                          className="flex-1"
                        />
                      </label>
                    ) : null}

                    {available.length > 0 ? (
                      <SettingsCard asChild>
                        <ul data-testid="provider-list">
                          {available.map((provider) => (
                            <AvailableRow
                              key={provider.id}
                              provider={provider}
                              busy={busy || busyId === provider.id}
                              readOnly={readOnly}
                              onLogin={(type) => void begin(provider.id, type)}
                            />
                          ))}
                        </ul>
                      </SettingsCard>
                    ) : needle && availableAll.length > 0 ? (
                      <EmptyState
                        data-testid="provider-no-match"
                        icon={<SearchIcon />}
                        title={t('webDashboard.settings.providers.noMatch', 'No provider called “{query}”', {
                          query: filter.trim(),
                        })}
                        description={t(
                          'webDashboard.settings.providers.noMatchDetail',
                          'Try the company name, like Google or Mistral.',
                        )}
                        secondaryAction={{
                          label: t('webDashboard.settings.providers.clearSearch', 'Clear search'),
                          onAction: () => setFilter(''),
                        }}
                      />
                    ) : (
                      <p className="text-sm text-po-dim">
                        {t(
                          'webDashboard.settings.providers.allConnected',
                          'Every provider Po knows about is connected.',
                        )}
                      </p>
                    )}
                  </div>

                  {sharing && sharing.peers.length > 0 ? (
                    <ProviderPeers peers={sharing.peers} hostLabel={hostLabel} />
                  ) : null}
                </>
              )}
            </SettingsSection>
          </TabsContent>
        </Tabs>
      ) : null}

      {flow ? (
        <LoginFlowDialog
          flow={flow}
          kind={classifyProvider(providers ? { providers } : { error: listError }, flow.providerId)}
          targetLabel={hostLabel}
          busy={busyId !== null}
          statusError={statusError}
          onRetryStatus={() => void retryStatus()}
          onAnswer={(promptId, value) => void answer(promptId, value)}
          onCancel={() => void cancel()}
          onClose={() => setFlow(null)}
        />
      ) : null}
    </SettingsPage>
  );
}
