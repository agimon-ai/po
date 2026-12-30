import {
  hostRevisionTopic,
  hubRevision,
  subscribeHubRevision,
  t,
  type ProviderSettingsAnchor,
  useT,
} from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  Dot,
  EmptyState,
  fontOf,
  Input,
  KebabIcon,
  ServerIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
} from '@agimon-ai/po-native-components';
import { isConnectedModel, providerRequestText } from '@agimon-ai/po-web-dashboard/core';
import type {
  AuthMethodType,
  LoginEvent,
  LoginFlowSnapshot,
  LoginPromptView,
  ProviderAuthSummary,
} from '@agimon-ai/po-web-dashboard/types';
import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AppState, Linking, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { currentSession } from '../services/deviceTrust';
import {
  answerLogin,
  cancelLogin,
  listProviders,
  logoutProvider,
  readLogin,
  readProviderSharing,
  NOT_INSTALLED,
  type ProviderSharingSettings,
  startLogin,
} from '../services/settingsApi';
import { ErrorLine, Group, Row } from './SettingsScreen';

/*
 * Providers at web parity (po-web-dashboard ProviderSettings): connected and a searchable
 * available list. A sign-in runs on the computer; the phone reads its flow on changes and relays the one question.
 */

/** The auth source Pi reports for a credential its own /login stored; the only kind sign-out removes. */
const STORED_SOURCE = 'stored';
type Translate = ReturnType<typeof useT>;
const ACTION_LABEL: Readonly<Record<AuthMethodType, (t: Translate) => string>> = {
  oauth: (t) => t('native.providers.action.oauth', 'Sign in'),
  api_key: (t) => t('native.providers.action.apiKey', 'API key'),
};
const SIGNED_IN: Readonly<Record<AuthMethodType, (t: Translate) => string>> = {
  oauth: (t) => t('native.providers.signedIn.oauth', 'Signed in with OAuth'),
  api_key: (t) => t('native.providers.signedIn.apiKey', 'Signed in with an API key'),
};
const SIGNED_IN_STORED: Readonly<Record<AuthMethodType, (t: Translate) => string>> = {
  oauth: (t) => t('native.providers.signedInStored.oauth', 'Signed in with OAuth, saved on your computer'),
  api_key: (t) => t('native.providers.signedInStored.apiKey', 'Signed in with an API key, saved on your computer'),
};
const METHOD_LABEL: Readonly<Record<AuthMethodType, (t: Translate) => string>> = {
  oauth: (t) => t('native.providers.method.oauth', 'OAuth'),
  api_key: (t) => t('native.providers.method.apiKey', 'API key'),
};
const PEER_STATUS = {
  ok: (t: Translate) => t('native.providers.peer.ok', 'Available'),
  unreachable: (t: Translate) => t('native.providers.peer.unreachable', 'Unreachable'),
  'no-https': (t: Translate) => t('native.providers.peer.noHttps', 'HTTPS required'),
} as const;

/** Opens a provider page in Safari. Only web addresses: the host relays them, but a scheme is not a page. */
function openPage(url: string): void {
  if (/^https?:\/\//iu.test(url)) void Linking.openURL(url);
}

/** "3 connected", the Settings root's line for this section. */
export function providersSummary(providers: readonly ProviderAuthSummary[]): string {
  const count = providers.filter(isConnectedModel).length;
  return t('native.providers.summary', '{count} connected', { count: String(count) });
}

export interface ProvidersModel {
  providers: ProviderAuthSummary[] | null;
  sharing?: ProviderSharingSettings | null;
  sharingError?: string;
  error: string;
  flow: LoginFlowSnapshot | null;
  busy: boolean;
  statusError: string;
  retryStatus: () => void;
  reload: () => Promise<void>;
  begin: (providerId: string, type: AuthMethodType) => void;
  answer: (promptId: string, value: string) => void;
  cancel: () => void;
  close: () => void;
  signOut: (providerId: string) => void;
}

/** The web page's state machine over the sealed channel: one call at a time, the flow fetched on pushed changes. */
export function useProviders(hostId?: string): ProvidersModel {
  // Resolve the implicit host once for this render, then bind even the follow-up writes to it.
  hostId ??= currentSession()?.hostId;
  const revisionTopic = hostRevisionTopic('providers', hostId);
  const revision = useSyncExternalStore(
    (listener) => subscribeHubRevision(revisionTopic, listener),
    () => hubRevision(revisionTopic),
  );
  const scope = useMemo(() => ({ active: false, providers: 0, sharing: 0, login: 0, busy: false }), [hostId]);
  const [visibleScope, setVisibleScope] = useState(scope);
  const [providers, setProviders] = useState<ProviderAuthSummary[] | null>(null);
  const [error, setError] = useState('');
  const [flow, setFlow] = useState<LoginFlowSnapshot | null>(null);
  const [statusError, setStatusError] = useState('');
  const [pending, setPending] = useState(false);
  const [sharing, setSharing] = useState<ProviderSharingSettings | null>(null);
  const [sharingError, setSharingError] = useState('');

  // Reset before children render, including when the same host is selected again after another host.
  if (visibleScope !== scope) {
    setVisibleScope(scope);
    setProviders(null);
    setSharing(null);
    setError('');
    setSharingError('');
    setFlow(null);
    setStatusError('');
    setPending(false);
  }
  useLayoutEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
      scope.providers++;
      scope.sharing++;
      scope.login++;
      scope.busy = false;
    };
  }, [scope]);

  useEffect(() => {
    const generation = ++scope.sharing;
    setSharing(null);
    setSharingError('');
    void readProviderSharing(hostId).then((result) => {
      if (!scope.active || generation !== scope.sharing) return;
      if ('settings' in result) setSharing(result.settings);
      else setSharingError(result.error === NOT_INSTALLED ? '' : result.error);
    });
  }, [hostId, revision, scope]);

  const reload = useCallback(async () => {
    if (!scope.active) return;
    const generation = ++scope.providers;
    const result = await listProviders(hostId);
    if (!scope.active || generation !== scope.providers) return;
    if ('providers' in result) {
      setProviders(result.providers);
      setError('');
    } else setError(result.error);
  }, [hostId, scope]);

  useEffect(() => {
    void reload();
  }, [reload, revision]);

  const applyFlow = useCallback(
    (latest: LoginFlowSnapshot) => {
      setStatusError('');
      setFlow((current) => (JSON.stringify(current) === JSON.stringify(latest) ? current : latest));
      if (latest.status !== 'running') void reload();
    },
    [reload],
  );

  const readStatus = useCallback(
    async (flowId: string, isCurrent: () => boolean) => {
      const result = await readLogin(flowId, hostId);
      if (!isCurrent()) return;
      if ('error' in result) setStatusError(result.error);
      else applyFlow(result.flow);
    },
    [hostId, applyFlow],
  );

  const flowId = flow?.id;
  const running = flow?.status === 'running';
  const pollIntervalMs = flow?.pollIntervalMs;
  useFocusEffect(
    useCallback(() => {
      if (flowId === undefined || !running) return;
      let stop: (() => void) | undefined;
      const update = () => {
        stop?.();
        if (AppState.currentState !== 'active') return;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const poll = async () => {
          if (!scope.active || stopped) return;
          if (!scope.busy) {
            const generation = ++scope.login;
            await readStatus(flowId, () => scope.active && !stopped && generation === scope.login);
          }
          if (scope.active && !stopped && pollIntervalMs !== undefined && pollIntervalMs > 0)
            timer = setTimeout(() => void poll(), pollIntervalMs);
        };
        stop = () => {
          stopped = true;
          clearTimeout(timer);
        };
        void poll();
      };
      update();
      const subscription = AppState.addEventListener('change', update);
      return () => {
        subscription.remove();
        stop?.();
      };
    }, [flowId, running, pollIntervalMs, readStatus, revision, scope]),
  );

  // Take the lock synchronously and invalidate any poll that started before this operation.
  const once = (work: (isCurrent: () => boolean) => Promise<void>) => {
    if (!scope.active || scope.busy) return;
    scope.busy = true;
    const generation = ++scope.login;
    const isCurrent = () => scope.active && generation === scope.login;
    setPending(true);
    void work(isCurrent).finally(() => {
      if (!isCurrent()) return;
      scope.busy = false;
      setPending(false);
    });
  };

  return {
    providers,
    sharing,
    sharingError,
    error,
    flow,
    statusError,
    busy: pending,
    reload,
    retryStatus: () => {
      if (flow) once((isCurrent) => readStatus(flow.id, isCurrent));
    },
    begin: (providerId, type) => {
      if (running) return;
      once(async (isCurrent) => {
        const result = await startLogin(providerId, type, hostId);
        if (!isCurrent()) return;
        if ('flow' in result) applyFlow(result.flow);
        else setError(result.error);
      });
    },
    answer: (promptId, value) => {
      if (!flow || !running) return;
      once(async (isCurrent) => {
        const result = await answerLogin(flow.id, promptId, value, hostId);
        if (!isCurrent()) return;
        if ('error' in result) {
          setStatusError(result.error);
          return;
        }
        applyFlow(result.flow);
        await readStatus(flow.id, isCurrent);
      });
    },
    cancel: () => {
      if (!flow || !running) return;
      once(async (isCurrent) => {
        const result = await cancelLogin(flow.id, hostId);
        if (!isCurrent()) return;
        if ('error' in result) setStatusError(result.error);
        else applyFlow(result.flow);
      });
    },
    close: () => {
      if (!scope.active || scope.busy) return;
      scope.login++;
      setFlow(null);
      setStatusError('');
    },
    signOut: (providerId) =>
      once(async (isCurrent) => {
        const result = await logoutProvider(providerId, hostId);
        if (!isCurrent()) return;
        if ('error' in result) setError(result.error);
        else await reload();
      }),
  };
}

function ProviderRequests({ provider }: { provider: ProviderAuthSummary }) {
  const t = useT();
  const text = providerRequestText(provider, t);
  if (!text) return null;
  return (
    <>
      <Text style={styles.rowDesc}>{text}</Text>
      {provider.authenticated?.source === STORED_SOURCE &&
      provider.methods.length > 0 &&
      provider.poFeatures?.status === 'missing_scope' ? (
        <Text style={styles.rowTitle}>{t('native.providers.reauthorize', 'Sign in again to allow this access.')}</Text>
      ) : null}
    </>
  );
}

function ConnectedStatus({ type, source }: NonNullable<ProviderAuthSummary['authenticated']>) {
  const t = useT();
  if (source === STORED_SOURCE) return <>{SIGNED_IN_STORED[type](t)}</>;
  if (!source) return <>{SIGNED_IN[type](t)}</>;
  return (
    <>
      {t('native.providers.usingKeyIn', 'Using the key in')} <Text style={styles.mono}>{source}</Text>
    </>
  );
}

export interface ProvidersScreenProps extends Omit<ProvidersModel, 'reload' | 'statusError' | 'retryStatus'> {
  statusError?: string;
  retryStatus?: () => void;
  anchor?: ProviderSettingsAnchor;
  providerId?: string;
  hostLabel?: string;
  initialActionProviderId?: string;
  onRetry: () => void;
}

export function ProvidersScreen({
  providers,
  sharing,
  sharingError,
  error,
  flow,
  statusError,
  retryStatus,
  anchor,
  providerId,
  hostLabel,
  initialActionProviderId,
  busy,
  begin,
  answer,
  cancel,
  close,
  signOut,
  onRetry,
}: ProvidersScreenProps) {
  const t = useT();
  const [filter, setFilter] = useState('');
  const [actionTarget, setActionTarget] = useState<ProviderAuthSummary | null>(() =>
    initialActionProviderId ? ((providers ?? []).find((entry) => entry.id === initialActionProviderId) ?? null) : null,
  );
  const [logout, setLogout] = useState<ProviderAuthSummary | null>(null);

  const hostName = hostLabel || t('native.providers.thisComputer', 'this computer');
  const needle = filter.trim().toLowerCase();
  const models = (providers ?? []).filter((provider) => provider.kind !== 'po-feature');
  const targetId = providerId ?? (anchor === 'po-features' || anchor === 'openai-codex' ? 'openai-codex' : undefined);
  if (targetId) models.sort((a, b) => Number(b.id === targetId) - Number(a.id === targetId));
  const connected = models.filter(isConnectedModel);
  const availableAll = models.filter((provider) => !isConnectedModel(provider));
  const available = availableAll.filter((provider) => `${provider.name} ${provider.id}`.toLowerCase().includes(needle));
  return (
    <>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <View style={styles.titleRow}>
            <Text style={styles.screenTitle}>{t('native.settings.providers', 'Providers')}</Text>
            <Badge tone="neutral" size="sm">
              {t('native.providers.appliesTo', 'Applies to {host}', { host: hostName })}
            </Badge>
          </View>
          <Text style={styles.caption}>
            {t('native.providers.storageCaption', 'Credentials stay on {host}.', { host: hostName })}
          </Text>
        </View>

        {providers === null && !error ? (
          <Spinner color="green" label={t('native.providers.reading', 'Reading providers')} />
        ) : null}

        {providers === null && error ? (
          <Group label={t('native.settings.providers', 'Providers')}>
            <Row
              title={t('native.providers.unreachable', "Po couldn't reach your providers just now")}
              description={t('native.providers.nothingChanged', 'Nothing has changed.')}
              last
            >
              <Button variant="outline" size="sm" style={styles.compactButton} onPress={onRetry}>
                {t('native.common.tryAgain', 'Try again')}
              </Button>
            </Row>
          </Group>
        ) : (
          <ErrorLine>{error}</ErrorLine>
        )}
        <ErrorLine>{sharingError}</ErrorLine>

        {providers !== null ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('native.providers.chatModels', 'Chat model providers')}</Text>
            <Text style={styles.sectionDesc}>
              {t('native.providers.chatModelsDesc', 'Connect providers that supply chat models on {host}.', {
                host: hostName,
              })}
            </Text>

            {models.length === 0 ? (
              <EmptyState
                icon={<ServerIcon size={24} color="dim" />}
                title={t('native.providers.zeroModelTitle', 'No chat model providers offered yet')}
                description={t(
                  'native.providers.zeroModelDesc',
                  '{host} has not offered any chat model providers yet. Check your host setup or try again.',
                  { host: hostName },
                )}
              />
            ) : (
              <>
                {connected.length > 0 ? (
                  <View style={styles.card}>
                    {connected.map((provider, index) => {
                      const auth = provider.authenticated!;
                      const shared = sharing
                        ? (sharing.providers.find((entry) => entry.id === provider.id)?.shared ?? false)
                        : undefined;
                      return (
                        <View key={provider.id} style={[styles.row, index > 0 ? styles.rowBorder : undefined]}>
                          <View style={styles.rowText}>
                            <View style={styles.nameRow}>
                              <Text style={styles.rowTitle}>{provider.name}</Text>
                              <Badge tone="green" size="sm">
                                {t('native.providers.connectedBadge', 'Connected')}
                              </Badge>
                            </View>
                            <Text style={styles.rowDesc}>
                              <ConnectedStatus {...auth} />
                              {shared !== undefined
                                ? `\n${
                                    shared
                                      ? t('native.providers.shared', 'Shared. Change sharing on this computer')
                                      : t('native.providers.notShared', 'Not shared. Change sharing on this computer')
                                  }`
                                : ''}
                            </Text>
                            <ProviderRequests provider={provider} />
                          </View>
                          {auth.source === STORED_SOURCE ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t('native.providers.rowActions', '{name} actions', {
                                name: provider.name,
                              })}
                              disabled={busy}
                              onPress={() => setActionTarget(provider)}
                              style={styles.overflowButton}
                            >
                              <KebabIcon size={18} color="dim" />
                            </Pressable>
                          ) : auth.source ? (
                            <Text style={styles.value}>
                              {t('native.providers.setByEnvironment', 'Set by your environment')}
                            </Text>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ) : null}
                <Text style={styles.rowTitle}>{t('native.providers.addProvider', 'Add a chat model provider')}</Text>

                {availableAll.length > 0 ? (
                  <Input
                    value={filter}
                    onChangeText={setFilter}
                    placeholder={t('native.providers.search', 'Search providers')}
                    accessibilityLabel={t('native.providers.search', 'Search providers')}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                ) : null}

                {available.length > 0 ? (
                  <View style={styles.card}>
                    {available.map((provider, index) => (
                      <View key={provider.id} style={[styles.row, index > 0 ? styles.rowBorder : undefined]}>
                        <View style={styles.rowText}>
                          <Text style={styles.rowTitle}>{provider.name}</Text>
                          <ProviderRequests provider={provider} />
                          {provider.methods.length === 0 ? (
                            <Text style={styles.rowDesc}>
                              {t('native.providers.readsEnvironment', 'Reads your environment')}
                            </Text>
                          ) : null}
                        </View>
                        {provider.methods.length > 0 ? (
                          <View style={styles.actions}>
                            {provider.methods.map((method) => (
                              <Button
                                key={method.type}
                                variant="outline"
                                size="sm"
                                style={styles.compactButton}
                                disabled={busy}
                                onPress={() => begin(provider.id, method.type)}
                              >
                                {ACTION_LABEL[method.type](t)}
                              </Button>
                            ))}
                          </View>
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : needle && availableAll.length > 0 ? (
                  <View style={styles.card}>
                    <View style={styles.row}>
                      <View style={styles.rowText}>
                        <Text style={styles.rowTitle}>
                          {t('native.providers.noMatch', 'No provider called “{query}”', {
                            query: filter.trim(),
                          })}
                        </Text>
                        <Text style={styles.rowDesc}>
                          {t('native.providers.noMatch.hint', 'Try the company name, like Google or Mistral.')}
                        </Text>
                      </View>
                    </View>
                  </View>
                ) : (
                  <Text style={styles.caption}>
                    {t('native.providers.allConnected', 'Every provider Po knows about is connected.')}
                  </Text>
                )}

                {sharing && sharing.peers.length > 0 ? (
                  <View style={styles.subsection}>
                    <Text style={styles.subTitle}>{t('native.providers.peers', 'Peer computers')}</Text>
                    <Text style={styles.caption}>
                      {t('native.providers.peersCaption', 'Sharing is edited on {host} directly.', {
                        host: hostName,
                      })}
                    </Text>
                    <View style={styles.card}>
                      {sharing.peers.map((peer, index) => {
                        const tone = peer.status === 'ok' ? 'green' : peer.status === 'unreachable' ? 'yellow' : 'red';
                        return (
                          <View key={peer.hostId} style={[styles.row, index > 0 ? styles.rowBorder : undefined]}>
                            <View style={styles.peerName}>
                              <Dot tone={tone} />
                              <Text style={styles.rowTitle}>{peer.machineName || peer.hostId}</Text>
                            </View>
                            <Badge tone={tone} size="sm">
                              {PEER_STATUS[peer.status](t)}
                            </Badge>
                          </View>
                        );
                      })}
                    </View>
                  </View>
                ) : null}
              </>
            )}
          </View>
        ) : null}
      </ScrollView>

      <Sheet
        open={flow !== null}
        onOpenChange={(open) => {
          if (open || !flow) return;
          if (flow.status === 'running') cancel();
          else close();
        }}
      >
        <SheetContent>
          {flow ? (
            <LoginFlow
              flow={flow}
              busy={busy}
              statusError={statusError}
              onRetryStatus={retryStatus}
              onAnswer={answer}
              onCancel={cancel}
              onClose={close}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <Sheet
        open={actionTarget !== null}
        onOpenChange={(open) => {
          if (!open) setActionTarget(null);
        }}
      >
        <SheetContent>
          {actionTarget ? (
            <>
              <SheetHeader>
                <SheetTitle>{actionTarget.name}</SheetTitle>
              </SheetHeader>
              <SheetBody style={styles.overflowSheetActions}>
                {actionTarget.methods.length > 0 ? (
                  <Button
                    variant="outline"
                    style={styles.sheetButton}
                    disabled={busy}
                    onPress={() => {
                      const target = actionTarget;
                      const method =
                        target.methods.find((entry) => entry.type === target.authenticated?.type) ?? target.methods[0];
                      setActionTarget(null);
                      if (method) begin(target.id, method.type);
                    }}
                  >
                    {t('native.providers.signInAgain', 'Sign in again')}
                  </Button>
                ) : null}
                <Button
                  variant="danger"
                  style={styles.sheetButton}
                  disabled={busy}
                  onPress={() => {
                    const target = actionTarget;
                    setActionTarget(null);
                    setLogout(target);
                  }}
                >
                  {t('native.account.signOut', 'Sign out')}
                </Button>
              </SheetBody>
              <SheetFooter>
                <Button variant="ghost" style={styles.sheetButton} onPress={() => setActionTarget(null)}>
                  {t('native.common.cancel', 'Cancel')}
                </Button>
              </SheetFooter>
            </>
          ) : null}
        </SheetContent>
      </Sheet>

      <Sheet
        open={logout !== null}
        onOpenChange={(open) => {
          if (!open) setLogout(null);
        }}
      >
        <SheetContent>
          {logout ? (
            <>
              <SheetHeader>
                <SheetTitle>{t('native.providers.signOutOf', 'Sign out of {name}', { name: logout.name })}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <View style={styles.sheetActions}>
                  <Button variant="outline" onPress={() => setLogout(null)}>
                    {t('native.common.cancel', 'Cancel')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={busy}
                    onPress={() => {
                      if (busy) return;
                      signOut(logout.id);
                      setLogout(null);
                    }}
                  >
                    {t('native.account.signOut', 'Sign out')}
                  </Button>
                </View>
              </SheetBody>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </>
  );
}

function FlowEvent({ event, step }: { event: LoginEvent; step: number }) {
  const t = useT();
  if (event.type === 'progress') return <Text style={styles.value}>{event.message}</Text>;
  const link = event.type === 'info' ? event.links?.[0] : undefined;
  return (
    <View style={styles.step}>
      <Text style={styles.stepNumber}>{step}</Text>
      <View style={styles.stepText}>
        {event.type === 'auth_url' ? (
          <>
            <Text style={styles.title}>{t('native.providers.flow.approve', 'Approve Po in your browser')}</Text>
            <Text style={styles.value}>
              {event.instructions ??
                t('native.providers.flow.approve.hint', 'It opens in Safari. Sign in and allow access.')}
            </Text>
          </>
        ) : event.type === 'device_code' ? (
          <>
            <Text style={styles.title}>{t('native.providers.flow.enterCode', 'Enter this code')}</Text>
            <Text selectable style={styles.code}>
              {event.userCode}
            </Text>
          </>
        ) : (
          <Text style={styles.value}>{event.message}</Text>
        )}
      </View>
      {event.type === 'auth_url' ? (
        <Button variant="outline" size="sm" style={styles.compactButton} onPress={() => openPage(event.url)}>
          {t('native.common.open', 'Open')}
        </Button>
      ) : event.type === 'device_code' ? (
        <Button
          variant="outline"
          size="sm"
          style={styles.compactButton}
          onPress={() => openPage(event.verificationUri)}
        >
          {t('native.common.open', 'Open')}
        </Button>
      ) : link ? (
        <Button variant="outline" size="sm" style={styles.compactButton} onPress={() => openPage(link.url)}>
          {link.label ?? t('native.common.open', 'Open')}
        </Button>
      ) : null}
    </View>
  );
}

function Prompt({
  prompt,
  remote,
  step,
  busy,
  onAnswer,
  onCancel,
}: {
  prompt: LoginPromptView;
  remote: boolean;
  step: number;
  busy: boolean;
  onAnswer: (promptId: string, value: string) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [value, setValue] = useState('');
  const paste = remote && prompt.type === 'manual_code';
  if (prompt.type === 'select') {
    return (
      <View style={styles.prompt}>
        <Text style={styles.title}>{prompt.message}</Text>
        {(prompt.options ?? []).map((option) => (
          <Button key={option.id} variant="outline" disabled={busy} onPress={() => onAnswer(prompt.id, option.id)}>
            {option.label}
          </Button>
        ))}
      </View>
    );
  }
  return (
    <View style={styles.prompt}>
      <View style={styles.step}>
        <Text style={styles.stepNumber}>{step}</Text>
        <View style={styles.stepText}>
          <Text style={styles.title}>
            {paste ? t('native.providers.flow.paste', 'Paste the address it ends on') : prompt.message}
          </Text>
          {/* The provider redirects to the computer's loopback address, so the last page fails here; its URL carries the code. */}
          {paste ? (
            <Text style={styles.value}>
              {t(
                'native.providers.flow.paste.hint',
                'The last page will not load on this phone. Copy the whole address from the address bar and paste it here.',
              )}
            </Text>
          ) : null}
        </View>
      </View>
      <Input
        value={value}
        onChangeText={setValue}
        placeholder={prompt.placeholder}
        accessibilityLabel={paste ? t('native.providers.flow.address', 'Sign-in address') : prompt.message}
        secureTextEntry={prompt.type === 'secret'}
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={() => value.trim() && onAnswer(prompt.id, value)}
      />
      <View style={styles.sheetActions}>
        <Button variant="outline" disabled={busy} onPress={onCancel}>
          {t('native.common.cancel', 'Cancel')}
        </Button>
        <View style={styles.flex}>
          <Button
            variant="primary"
            disabled={busy || value.trim() === ''}
            loading={busy}
            onPress={() => onAnswer(prompt.id, value)}
          >
            {t('native.providers.flow.faceId', 'Continue with Face ID')}
          </Button>
        </View>
      </View>
    </View>
  );
}

function LoginFlow({
  flow,
  busy,
  statusError,
  onRetryStatus,
  onAnswer,
  onCancel,
  onClose,
}: {
  flow: LoginFlowSnapshot;
  busy: boolean;
  onAnswer: (promptId: string, value: string) => void;
  onCancel: () => void;
  statusError?: string;
  onRetryStatus?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const steps = flow.events.filter((event) => event.type !== 'progress').length;
  let step = 0;
  return (
    <>
      <SheetHeader>
        <View style={styles.stepText}>
          <SheetTitle>{t('native.providers.flow.title', 'Sign in to {name}', { name: flow.providerName })}</SheetTitle>
          <Text style={styles.value}>{METHOD_LABEL[flow.type](t)}</Text>
        </View>
      </SheetHeader>
      <SheetBody>
        {statusError ? (
          <>
            <ErrorLine>{statusError}</ErrorLine>
            {onRetryStatus ? (
              <Button variant="outline" disabled={busy} onPress={onRetryStatus}>
                {t('native.providers.flow.retryStatus', 'Retry status')}
              </Button>
            ) : null}
          </>
        ) : null}
        {flow.events.map((event, index) => (
          <FlowEvent key={index} event={event} step={event.type === 'progress' ? step : ++step} />
        ))}
        {flow.status === 'running' && flow.prompt ? (
          // Keyed by prompt so a new question starts with an empty field.
          <Prompt
            key={flow.prompt.id}
            prompt={flow.prompt}
            remote={flow.remote === true}
            step={steps + 1}
            busy={busy}
            onAnswer={onAnswer}
            onCancel={onCancel}
          />
        ) : null}
        {flow.status === 'running' && !flow.prompt ? (
          <View style={styles.sheetActions}>
            <Spinner color="green" label={t('native.providers.flow.waiting', 'Waiting for the provider')} />
            <View style={styles.flex} />
            <Button variant="outline" disabled={busy} onPress={onCancel}>
              {t('native.common.cancel', 'Cancel')}
            </Button>
          </View>
        ) : null}
        {flow.status === 'succeeded' ? (
          <Text style={styles.ok}>
            {t('native.providers.flow.succeeded', "You're signed in to {name}. Every session can use it now.", {
              name: flow.providerName,
            })}
          </Text>
        ) : null}
        {flow.status === 'failed' ? (
          <ErrorLine>{flow.error ?? t('native.providers.flow.failed', 'Sign-in failed.')}</ErrorLine>
        ) : null}
        {flow.status === 'cancelled' ? (
          <Text style={styles.value}>{t('native.providers.flow.cancelled', 'Sign-in cancelled.')}</Text>
        ) : null}
        {flow.status !== 'running' ? (
          <Button variant="outline" disabled={busy} onPress={onClose}>
            {t('native.common.done', 'Done')}
          </Button>
        ) : null}
        <Text style={styles.footnote}>
          {t('native.providers.flow.footnote', 'The credential is saved on your computer, never on this phone.')}
        </Text>
      </SheetBody>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    content: {
      gap: theme.spacing(4),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(4),
      paddingBottom: theme.spacing(10),
    },
    header: { gap: theme.spacing(2) },
    titleRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
    screenTitle: {
      fontFamily: sans,
      fontSize: theme.fontSize.xl,
      lineHeight: theme.lineHeight.xl,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    caption: { ...text('sm', theme.colors.dim) },
    section: { gap: theme.spacing(2.5) },
    sectionTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    sectionDesc: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    nameRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(1.5) },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    rowDesc: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    compactButton: { minHeight: 44, minWidth: 44 },
    card: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
      overflow: 'hidden',
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3.5),
      paddingVertical: theme.spacing(2.5),
      minHeight: 56,
    },
    rowBorder: { borderTopWidth: 1, borderTopColor: theme.colors.border },
    rowText: { flex: 1, gap: theme.spacing(0.5) },
    overflowButton: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: theme.borderRadius.md,
    },
    subsection: { gap: theme.spacing(2) },
    subTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    peerName: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    overflowSheetActions: { gap: theme.spacing(2.5) },
    sheetButton: { minHeight: 44, width: '100%' },
    flex: { flex: 1 },
    title: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    value: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    mono: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono) },
    code: { ...text('lg', theme.colors.hi), fontFamily: fontOf(theme.fontFamily.mono), letterSpacing: 2 },
    ok: text('base', theme.colors.green),
    actions: { flexDirection: 'row', gap: theme.spacing(1) },
    step: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(3) },
    stepText: { flex: 1, minWidth: 0, gap: 2 },
    stepNumber: {
      ...text('sm', theme.colors.green),
      fontWeight: theme.fontWeight.semibold,
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 1.5,
      borderColor: theme.colors.green,
      textAlign: 'center',
      lineHeight: 19,
    },
    prompt: { gap: theme.spacing(4) },
    sheetActions: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    footnote: { ...text('sm', theme.colors.dim), textAlign: 'center' },
  };
});
