import { type FederationProvider, t } from '@agimon-ai/po-core/native';
import { Badge, Button, fontOf, HostFilter, HostTag, InfoStrip } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface ProviderCandidate {
  hostId: string;
  packageName: string;
  operations: string[];
}
export interface WorkspaceProvidersProps {
  providers: readonly FederationProvider[];
  candidates: readonly ProviderCandidate[];
  hostNames?: Readonly<Record<string, string>>;
  selection?: ProviderCandidate;
  now?: () => number;
  busy?: boolean;
  loading?: boolean;
  error?: string;
  notice?: string;
  onRefresh?: () => void;
  onSelect: (candidate?: ProviderCandidate) => void;
  onApprove: () => void;
  onRevoke: (provider: FederationProvider) => void;
}

/** The workspace's advisory capability list. Listing a provider never loads its plugin UI. */
export function WorkspaceProvidersView({
  providers,
  candidates,
  hostNames = {},
  now = Date.now,
  busy,
  loading,
  error,
  notice,
  onRefresh,
  onSelect,
  onRevoke,
}: WorkspaceProvidersProps) {
  const [filter, setFilter] = useState<string | null>(null);
  const hostIds = [...new Set([...providers, ...candidates].map((item) => item.hostId))];
  const visibleProviders = providers.filter((item) => filter === null || item.hostId === filter);
  const visibleCandidates = candidates.filter((item) => filter === null || item.hostId === filter);
  const hostName = (id: string) => hostNames[id] ?? id;
  return (
    <>
      <View style={styles.content}>
        <Text style={styles.heading} accessibilityRole="header">
          {t('native.workspaceProviders.title', 'Plugins')}
        </Text>
        <Text style={styles.meta}>
          {t(
            'native.workspaceProviders.lede',
            'Available to this workspace. Remote plugin screens are not loaded on this phone.',
          )}
        </Text>
        <HostFilter hosts={hostIds.map((id) => ({ id, label: hostName(id) }))} value={filter} onChange={setFilter} />
        {notice ? <Text style={styles.ask}>{notice}</Text> : null}
        {loading ? (
          <Text style={styles.meta}>{t('native.workspaceProviders.checking', 'Checking capabilities…')}</Text>
        ) : null}
        {error ? (
          <Text style={styles.error} accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
        {onRefresh ? (
          <Button variant="ghost" disabled={busy || loading} onPress={onRefresh}>
            {t('native.workspaceProviders.checkAgain', 'Check again')}
          </Button>
        ) : null}
        {!loading && providers.length === 0 ? (
          <Text style={styles.meta}>{t('native.workspaceProviders.empty', 'No capabilities listed yet.')}</Text>
        ) : null}
        {visibleProviders.map((provider) => (
          <View key={`${provider.hostId}/${provider.packageName}`} style={styles.row}>
            <Text style={styles.title}>{providerPackageLabel(provider.packageName)}</Text>
            <HostTag label={hostName(provider.hostId)} />
            <Text style={styles.meta}>{permissionSummary(provider.operations.flatMap((op) => op.names))}</Text>
            {provider.status === 'unavailable' ? (
              <Badge tone="neutral">{t('native.workspaceProviders.unavailable', 'Unavailable')}</Badge>
            ) : null}
            {provider.provenance === 'consented' ? (
              <View style={styles.actions}>
                {provider.reason === 'consent-expired' ||
                (provider.expiresAt !== undefined && provider.expiresAt <= now()) ? (
                  <InfoStrip
                    message={t(
                      'native.workspaceProviders.expired',
                      'Permission has expired. Renew whenever you are ready.',
                    )}
                    actionLabel={t('native.workspaceProviders.renew', 'Renew permission')}
                    onAction={
                      busy
                        ? undefined
                        : () =>
                            onSelect({
                              hostId: provider.hostId,
                              packageName: provider.packageName,
                              operations: provider.operations
                                .filter((op) => op.scope === 'workspace')
                                .flatMap((op) => op.names),
                            })
                    }
                  />
                ) : null}
                <Button variant="ghost" disabled={busy} onPress={() => onRevoke(provider)}>
                  {t('native.workspaceProviders.revoke', 'Revoke permission')}
                </Button>
              </View>
            ) : null}
          </View>
        ))}
        {visibleCandidates.map((candidate) => (
          <View key={`${candidate.hostId}/${candidate.packageName}`} style={styles.row}>
            <Text style={styles.title}>{providerPackageLabel(candidate.packageName)}</Text>
            <HostTag label={hostName(candidate.hostId)} />
            <Text style={styles.meta}>{permissionSummary(candidate.operations)}</Text>
            <Button variant="outline" disabled={busy} onPress={() => onSelect(candidate)}>
              {t('native.workspaceProviders.review', 'Review provider')}
            </Button>
          </View>
        ))}
      </View>
    </>
  );
}

export function providerPackageLabel(name: string): string {
  return name
    .split('/')
    .at(-1)!
    .replace(/^po-/, '')
    .replace(/[-_]/g, ' ')
    .replace(/^./, (letter) => letter.toUpperCase());
}
export function permissionSummary(operations: readonly string[]): string {
  const read = operations.some((op) => ['list', 'get', 'history'].includes(op.split('.').at(-1)!));
  const write = operations.some((op) => !['list', 'get', 'history'].includes(op.split('.').at(-1)!));
  return read && write
    ? t('native.workspaceProviders.readWrite', 'Read and change workspace data')
    : write
      ? t('native.workspaceProviders.write', 'Change workspace data')
      : t('native.workspaceProviders.read', 'Read workspace data');
}

/** Shared by the pushed screen and deterministic approval target. */
export function ProviderApproval({
  candidate,
  hostName,
  error,
}: {
  candidate: ProviderCandidate;
  hostName: string;
  error?: string;
}) {
  return (
    <View style={styles.content}>
      <Text style={styles.title}>{providerPackageLabel(candidate.packageName)}</Text>
      <HostTag label={hostName} />
      <Text style={styles.meta}>
        {t('native.workspaceProviders.approval.host', 'On {host}, another person’s hub.', { host: hostName })}
      </Text>
      <Text style={styles.body}>
        {t(
          'native.workspaceProviders.approval.body',
          'Allow this hub to read and change this workspace’s {name} data. Your phone will ask you to sign two permissions, valid for up to 30 days. You can revoke them here.',
          { name: providerPackageLabel(candidate.packageName) },
        )}
      </Text>
      <Text style={styles.meta}>{permissionSummary(candidate.operations)}</Text>
      {error ? (
        <Text style={styles.error} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing(3), padding: theme.spacing(4) },
  row: {
    gap: theme.spacing(2),
    paddingVertical: theme.spacing(3),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  ask: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.magenta,
  },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
  actions: { gap: theme.spacing(2) },
}));
