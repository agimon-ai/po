import { type FederationProvider, t } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';
import { splitHostId } from '@agimon-ai/po-web-dashboard/core';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';
import { ScrollView } from 'react-native';

import {
  accountGrants,
  accountTrust,
  selectedIdentityIssuer,
  accountGeneration,
  identityToken,
  signedInAccount,
} from '../services/accountClient';
import { apiTransportForHost } from '../services/apiTransport';
import { hostDisplayName, loadHost, loadHosts } from '../services/deviceTrust';
import {
  createWorkspaceProviderClient,
  parseProviderNetwork,
  parseWorkspaceProviders,
} from '../services/workspaceProviders';
import { ProviderApproval, WorkspaceProvidersView, type ProviderCandidate } from './WorkspaceProviders';

type Client = ReturnType<typeof createWorkspaceProviderClient>;
/** Keeps provider permissions on the selected workspace's home, not the most recent connection. */
export function WorkspaceProvidersSection({
  workspaceId,
  approvalCandidate,
}: {
  workspaceId: string;
  approvalCandidate?: ProviderCandidate;
}) {
  const navigation =
    useNavigation<
      NativeStackNavigationProp<{ ProviderApproval: { workspaceId: string; candidate: ProviderCandidate } }>
    >();
  const accountEpoch = useStore(accountGeneration);
  const [providers, setProviders] = useState<FederationProvider[]>();
  const [candidates, setCandidates] = useState<ProviderCandidate[]>([]);
  const [hostNames, setHostNames] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const client = useRef<Client | undefined>(undefined);
  const generation = useRef(0);
  const refresh = useRef<() => Promise<void>>(async () => undefined);
  useEffect(() => {
    const epoch = ++generation.current;
    const current = () => generation.current === epoch;
    const owner = splitHostId(workspaceId);
    const id = owner?.localId ?? workspaceId;
    setProviders(undefined);
    setCandidates([]);
    setError(undefined);
    setNotice(undefined);
    setLoading(true);
    setBusy(false);
    client.current = undefined;
    refresh.current = async () => {
      const host = await loadHost(owner?.hostId);
      if (!host)
        throw new Error(
          t('native.workspaceProviders.connectHome', 'Connect to the workspace’s home hub to check providers.'),
        );
      const request = apiTransportForHost(host.id);
      const response = await request('/api/compositions');
      if (!response.ok)
        throw new Error(t('native.workspaceProviders.checkFailed', 'Workspace capabilities could not be checked.'));
      const body: unknown = await response.json();
      if (!current()) return;
      setProviders(parseWorkspaceProviders(body, id));
      const network = parseProviderNetwork(body);
      if (!network) return;
      const labels: Record<string, string> = { [network.hostId]: hostDisplayName(host) };
      await Promise.all(
        (await loadHosts())
          .filter((entry) => entry.id !== host.id)
          .map(async (entry) => {
            try {
              const answer = await apiTransportForHost(entry.id)('/api/compositions');
              const metadata = answer.ok ? parseProviderNetwork(await answer.json()) : undefined;
              if (metadata) labels[metadata.hostId] = hostDisplayName(entry);
            } catch {
              // Optional display metadata only. A disconnected paired host retains its literal host id.
              labels[entry.id] = hostDisplayName(entry);
            }
          }),
      );
      if (!current()) return;
      setHostNames(labels);
      let issuer: string;
      try {
        issuer = await selectedIdentityIssuer();
      } catch {
        setNotice(
          t('native.workspaceProviders.signInRemote', 'Sign in to manage providers from another person’s hub.'),
        );
        return;
      }
      const signedIn = await signedInAccount(issuer);
      if (!current()) return;
      if (!signedIn) {
        setNotice(
          t('native.workspaceProviders.signInRemote', 'Sign in to manage providers from another person’s hub.'),
        );
        return;
      }
      setNotice(undefined);
      const api = createWorkspaceProviderClient(
        {
          request,
          trust: accountTrust,
          grants: accountGrants,
          async account() {
            const signedIn = await signedInAccount(await selectedIdentityIssuer());
            if (!signedIn)
              throw new Error(t('native.workspaceProviders.signIn', 'Sign in to manage workspace providers.'));
            const { auth, record } = signedIn;
            if (!record)
              throw new Error(
                t('native.workspaceProviders.approvePhone', 'Approve this phone before managing workspace providers.'),
              );
            return { record, token: await identityToken(auth, record, network.networkId) };
          },
        },
        { ...network, workspaceId: id },
      );
      const list = await api.list();
      if (!current()) return;
      client.current = api;
      setCandidates(list.candidates);
      setProviders((current) =>
        current?.map((provider) => {
          const consent = list.consents.find(
            (item) =>
              item.providerHostId === provider.hostId &&
              item.packageName === provider.packageName &&
              item.workspaceId === id,
          );
          return consent ? { ...provider, expiresAt: consent.expiresAt } : provider;
        }),
      );
    };
    void refresh
      .current()
      .catch((reason) => {
        if (current())
          setError(
            reason instanceof Error
              ? reason.message
              : t('native.workspaceProviders.providersFailed', 'Providers could not be checked.'),
          );
      })
      .finally(() => {
        if (current()) setLoading(false);
      });
    return () => {
      generation.current++;
    };
  }, [workspaceId, accountEpoch]);
  async function act(action: (api: Client) => Promise<void>) {
    if (busy || !client.current) return;
    const epoch = generation.current;
    setBusy(true);
    setError(undefined);
    try {
      await action(client.current);
      if (generation.current !== epoch) return;
      await refresh.current();
      if (approvalCandidate) navigation.goBack();
    } catch (reason) {
      if (generation.current === epoch)
        setError(
          reason instanceof Error
            ? reason.message
            : t('native.workspaceProviders.saveFailed', 'Provider permission could not be saved.'),
        );
    } finally {
      if (generation.current === epoch) setBusy(false);
    }
  }
  // Single-host and unclaimed hubs keep their previous workspace screen.
  if (providers === undefined && !loading && !error) return null;
  if (approvalCandidate)
    return (
      <ScrollView>
        <ProviderApproval
          candidate={approvalCandidate}
          hostName={hostNames[approvalCandidate.hostId] ?? approvalCandidate.hostId}
          error={error}
        />
        <Button
          variant="primary"
          disabled={busy || loading || !client.current}
          loading={busy}
          onPress={() => void act((api) => api.approve(approvalCandidate))}
        >
          {t('native.workspaceProviders.approve', 'Approve provider')}
        </Button>
      </ScrollView>
    );
  return (
    <WorkspaceProvidersView
      providers={providers ?? []}
      candidates={candidates}
      hostNames={hostNames}
      busy={busy}
      loading={loading}
      error={error}
      notice={notice}
      onRefresh={() => {
        const epoch = generation.current;
        setLoading(true);
        setError(undefined);
        void refresh
          .current()
          .catch((reason) => {
            if (generation.current === epoch)
              setError(
                reason instanceof Error
                  ? reason.message
                  : t('native.workspaceProviders.providersFailed', 'Providers could not be checked.'),
              );
          })
          .finally(() => {
            if (generation.current === epoch) setLoading(false);
          });
      }}
      onSelect={(candidate) => {
        if (candidate) navigation.navigate('ProviderApproval', { workspaceId, candidate });
      }}
      onApprove={() => undefined}
      onRevoke={(provider) => void act((api) => api.revoke(provider.hostId, provider.packageName))}
    />
  );
}
