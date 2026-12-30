import { t as translate, useT } from '@agimon-ai/po-core/web';
import {
  Badge,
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
  DropdownMenuTrigger,
  Input,
  KebabIcon,
  Label,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
  Skeleton,
} from '@agimon-ai/po-web-components';
import { poRequestInit } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useState } from 'react';

import { forgetPairedHost, onPairedHostsChanged, pairedHosts } from '../../lib/pairedHosts';
import { sessionsStore } from '../../stores/sessionsStore';
import { HostPairing } from './HostPairing';

const resolveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) => fetcher(input, init);

/** The cockpit's process-local host table, served by po-web on the loopback presentation origin. */
const HOSTS_API = '/api/hosts';

export interface CockpitHost {
  hostKey: string;
  origin: string;
  label: string;
}

export function namedHosts(hosts: readonly CockpitHost[]) {
  return hosts.filter(({ hostKey }) => hostKey !== 'cloud');
}

export function hostSessionPath(hostId: string, sessionIds: readonly string[]) {
  const session = sessionIds.find((id) => id.startsWith(hostId + '/'));
  return session ? '/session/' + encodeURIComponent(session) : undefined;
}

export function isQuickTunnel(origin: string): boolean {
  try {
    return new URL(origin).hostname.toLowerCase().replace(/\.$/u, '').endsWith('.trycloudflare.com');
  } catch {
    return false;
  }
}

/** Host keys are 1-80 ASCII letters, digits, `_` or `-`; the server rejects anything else. */
export function hostKeyFor(label: string, taken: readonly CockpitHost[]): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 72) || 'host';
  let key = base;
  for (let n = 2; key === 'cloud' || taken.some((host) => host.hostKey === key); n += 1) key = `${base}-${n}`;
  return key;
}

async function readError(response: Response): Promise<string> {
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
  return typeof body?.error === 'string'
    ? body.error
    : translate('webDashboard.settings.hosts.tableError', 'Po could not reach the host table ({status}).', {
        status: response.status,
      });
}

type HostsState = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; hosts: CockpitHost[] };

type HostsRequest = (input: string, init?: RequestInit) => Promise<Response>;

/** Module-level so the default keeps one identity across renders and never re-triggers the load. */
const browserRequest: HostsRequest = (input, init) => resolveFetch(input, poRequestInit(input, init));

export interface HostsSettingsLogger {
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface HostsSettingsProps {
  /** Overrides the network for stories and tests. */
  request?: HostsRequest;
  /** Optional injected logger for non-fatal storage failures. */
  logger?: HostsSettingsLogger;
}

export function HostsSettings({ request = browserRequest, logger }: HostsSettingsProps) {
  const t = useT();
  const [state, setState] = useState<HostsState>({ kind: 'loading' });
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [origin, setOrigin] = useState('');
  const [addError, setAddError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [forgetting, setForgetting] = useState<CockpitHost>();
  const [pairing, setPairing] = useState<CockpitHost>();

  const [connections, setConnections] = useState(pairedHosts);
  const [emptyHost, setEmptyHost] = useState<CockpitHost>();
  useEffect(() => onPairedHostsChanged(() => setConnections(pairedHosts())), []);
  const connected = connections.map((entry) => entry.host);
  function openHost(host: CockpitHost) {
    const entry = pairedHosts().find((item) => sameHost(item.host, host));
    if (!entry) return;
    const path = hostSessionPath(entry.grant.hostId, sessionsStore.state.order);
    if (!path) {
      setEmptyHost(host);
      return;
    }
    window.history.pushState(null, '', path);
    window.dispatchEvent(new Event('popstate'));
  }
  const refresh = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const response = await request(HOSTS_API, { credentials: 'same-origin' });
      if (!response.ok) {
        setState({ kind: 'error', message: await readError(response) });
        return;
      }
      const body = (await response.json()) as { hosts?: CockpitHost[] };
      setState({ kind: 'ready', hosts: namedHosts(body.hosts ?? []) });
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }, [request]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const hosts = state.kind === 'ready' ? state.hosts : [];
  const denied = isQuickTunnel(origin.trim());

  async function add(): Promise<void> {
    if (busy || denied) return;
    setBusy(true);
    setAddError(undefined);
    try {
      const response = await request(HOSTS_API, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostKey: hostKeyFor(label, hosts), origin: origin.trim(), label: label.trim() }),
      });
      if (!response.ok) {
        setAddError(await readError(response));
        return;
      }
      setPairing({ hostKey: hostKeyFor(label, hosts), origin: new URL(origin.trim()).origin, label: label.trim() });
      setAdding(false);
      setLabel('');
      setOrigin('');
      await refresh();
    } catch (error) {
      setAddError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function forget(host: CockpitHost): Promise<void> {
    setBusy(true);
    try {
      const response = await request(`${HOSTS_API}/${encodeURIComponent(host.hostKey)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!response.ok && response.status !== 404) {
        setState({ kind: 'error', message: await readError(response) });
        return;
      }
      forgetPairedHost(host);
      try {
        forgetPairedHost(host, window.sessionStorage);
      } catch (error) {
        // Storage denied: the in-memory host is already removed, only the stored grant lingers this tab.
        logger?.warn('Po could not clear the stored host pairing', {
          error: error instanceof Error ? error.name : typeof error,
        });
      }
      setForgetting(undefined);
      await refresh();
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }

  const selected = emptyHost && connections.find((entry) => sameHost(entry.host, emptyHost));
  const available = useStore(sessionsStore, (state) => selected && hostSessionPath(selected.grant.hostId, state.order));
  if (emptyHost && selected)
    return (
      <SettingsPage data-testid="hosts-settings">
        <EmptyHost
          onOpen={available ? () => openHost(emptyHost) : undefined}
          host={emptyHost}
          onBack={() => setEmptyHost(undefined)}
        />
      </SettingsPage>
    );
  return (
    <SettingsPage data-testid="hosts-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.hosts.title', 'Hosts')}</SettingsTitle>
        <SettingsDescription>
          {t('webDashboard.settings.hosts.description', 'Each host has its own connection and trusted plugins.')}
        </SettingsDescription>
      </SettingsHeader>

      {state.kind === 'loading' ? (
        <SettingsCard role="status" aria-busy className="gap-4 p-5">
          <span className="sr-only">{t('webDashboard.settings.hosts.reading', 'Reading your hosts')}</span>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-72" />
        </SettingsCard>
      ) : state.kind === 'error' ? (
        <SettingsCard>
          <SettingsRow title={state.message}>
            <SettingsRowText role="alert">
              <SettingsRowTitle className="text-po-red">
                {t('webDashboard.settings.hosts.readError', "Po couldn't read your hosts")}
              </SettingsRowTitle>
              <SettingsRowDescription>{state.message}</SettingsRowDescription>
            </SettingsRowText>
            <Button variant="outline" size="sm" onClick={() => void refresh()}>
              {t('webDashboard.settings.hosts.retry', 'Try again')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      ) : (
        <HostList
          hosts={hosts}
          connected={connected}
          onOpen={openHost}
          onConnect={setPairing}
          onForget={setForgetting}
        />
      )}

      {adding ? (
        <SettingsCard className="flex max-w-lg flex-col gap-4 p-5" data-testid="add-host">
          <p>
            {t(
              'webDashboard.settings.hosts.addIntro',
              'Add a named-tunnel host to this cockpit. Pairing trusts its plugin code, but does not link hosts.',
            )}
          </p>
          <Label htmlFor="host-label">{t('webDashboard.settings.hosts.label', 'Host label')}</Label>
          <Input id="host-label" value={label} onChange={(event) => setLabel(event.target.value)} />
          <Label htmlFor="host-origin">{t('webDashboard.settings.hosts.address', 'Host address')}</Label>
          <Input
            id="host-origin"
            value={origin}
            // no-untranslated-jsx: ignore - an example address format, not prose
            placeholder="https://host.example.com"
            onChange={(event) => setOrigin(event.target.value)}
            aria-invalid={denied || addError !== undefined}
            aria-describedby="host-help"
          />
          <p
            id="host-help"
            role={denied || addError !== undefined ? 'alert' : undefined}
            data-denied={denied || addError !== undefined || undefined}
            className="text-sm text-po-dim data-denied:text-po-red"
          >
            {denied
              ? t(
                  'webDashboard.settings.hosts.quickTunnelDenied',
                  'Quick-tunnel hosts cannot be added here. Add this host in the Po app instead.',
                )
              : (addError ?? t('webDashboard.settings.hosts.addHelp', 'Your sign-in stays separate for every host.'))}
          </p>
          <Button
            variant="primary"
            disabled={denied || busy || !label.trim() || !origin.trim()}
            onClick={() => void add()}
          >
            {t('webDashboard.settings.hosts.continue', 'Continue to pairing')}
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              setAdding(false);
              setAddError(undefined);
            }}
          >
            {t('webDashboard.settings.hosts.cancel', 'Cancel')}
          </Button>
        </SettingsCard>
      ) : state.kind === 'ready' ? (
        <div>
          <Button variant="primary" onClick={() => setAdding(true)}>
            {t('webDashboard.settings.hosts.add', 'Add host')}
          </Button>
        </div>
      ) : null}

      <p className="text-sm text-po-dim">
        {t(
          'webDashboard.settings.hosts.forgetNote',
          'Forgetting a host here keeps its host links. Unlinking is separate.',
        )}
      </p>

      {pairing ? (
        <HostPairing
          host={pairing}
          request={request}
          onClose={() => setPairing(undefined)}
          onConnected={() => {
            setPairing(undefined);
            openHost(pairing);
          }}
        />
      ) : null}

      <Dialog open={forgetting !== undefined} onOpenChange={(open) => (open ? undefined : setForgetting(undefined))}>
        <DialogContent>
          <DialogHeader className="flex-col items-start">
            <DialogTitle>
              {t('webDashboard.settings.hosts.forgetTitle', 'Forget {name}?', { name: forgetting?.label ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {t(
                'webDashboard.settings.hosts.forgetDetail',
                'Remove {name} from this cockpit. Pair again to reconnect. Its host links stay in place.',
                { name: forgetting?.label ?? '' },
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>{t('webDashboard.settings.hosts.forgetBody', 'Your other hosts stay connected.')}</DialogBody>
          <DialogFooter className="px-4 pb-4">
            <Button variant="outline" onClick={() => setForgetting(undefined)}>
              {t('webDashboard.settings.hosts.cancel', 'Cancel')}
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => forgetting && void forget(forgetting)}>
              {t('webDashboard.settings.hosts.forgetConfirm', 'Forget host')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPage>
  );
}

function sameHost(a: CockpitHost, b: CockpitHost) {
  return a.hostKey === b.hostKey && a.origin === b.origin;
}
export function HostList({
  hosts,
  connected,
  onOpen,
  onConnect,
  onForget,
}: {
  hosts: readonly CockpitHost[];
  connected: readonly CockpitHost[];
  onOpen: (host: CockpitHost) => void;
  onConnect: (host: CockpitHost) => void;
  onForget: (host: CockpitHost) => void;
}) {
  const t = useT();
  return (
    <SettingsCard aria-label={t('webDashboard.settings.hosts.list', 'Hosts')}>
      {hosts.length === 0 ? (
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>{t('webDashboard.settings.hosts.empty', 'No other hosts yet')}</SettingsRowTitle>
            <SettingsRowDescription>
              {t('webDashboard.settings.hosts.emptyDetail', 'Add a named-tunnel host to see its sessions here.')}
            </SettingsRowDescription>
          </SettingsRowText>
        </SettingsRow>
      ) : (
        hosts.map((host) => {
          const active = connected.some((entry) => sameHost(entry, host));
          return (
            <SettingsRow key={host.hostKey} className="flex-wrap">
              <SettingsRowText>
                <SettingsRowTitle className="break-all">{host.label}</SettingsRowTitle>
                <SettingsRowDescription className="break-all first-letter:normal-case">
                  {new URL(host.origin).host}
                </SettingsRowDescription>
                <div className="flex flex-wrap gap-2">
                  <Badge tone={active ? 'green' : 'neutral'}>
                    {active
                      ? t('webDashboard.settings.hosts.connected', 'Connected')
                      : t('webDashboard.settings.hosts.notPaired', 'Not paired')}
                  </Badge>
                  {active && <Badge>{t('webDashboard.settings.hosts.tabOnly', 'This tab only')}</Badge>}
                </div>
              </SettingsRowText>
              <Button variant="outline" onClick={() => (active ? onOpen(host) : onConnect(host))}>
                {active
                  ? t('webDashboard.settings.hosts.open', 'Open')
                  : t('webDashboard.settings.hosts.connect', 'Connect')}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    data-testid={`host-actions-${host.hostKey}`}
                    aria-label={t('webDashboard.settings.hosts.actions', 'Actions for {name}', { name: host.label })}
                  >
                    <KebabIcon aria-hidden className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem variant="destructive" onSelect={() => onForget(host)}>
                    {t('webDashboard.settings.hosts.forget', 'Forget')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SettingsRow>
          );
        })
      )}
    </SettingsCard>
  );
}
export function EmptyHost({ host, onBack, onOpen }: { onOpen?: () => void; host: CockpitHost; onBack: () => void }) {
  const t = useT();
  return (
    <>
      <SettingsHeader>
        <SettingsTitle>{host.label}</SettingsTitle>
      </SettingsHeader>
      <SettingsCard>
        <SettingsRow className="flex-wrap">
          {onOpen ? (
            <Button variant="primary" onClick={onOpen}>
              {t('webDashboard.settings.hosts.open', 'Open')}
            </Button>
          ) : (
            <SettingsRowText role="status">
              <SettingsRowTitle>
                {t('webDashboard.settings.hosts.noSessions', 'No sessions on {name}', { name: host.label })}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'webDashboard.settings.hosts.noSessionsDetail',
                  'This host is connected. Sessions you can access will appear here.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
          )}
          <Button variant="outline" onClick={onBack}>
            {t('webDashboard.settings.hosts.back', 'Back to hosts')}
          </Button>
        </SettingsRow>
      </SettingsCard>
    </>
  );
}
