import { useT } from '@agimon-ai/po-core/native';
import { Button, EmptyState, ListRow, Panel, SectionLabel, Spinner, fontOf } from '@agimon-ai/po-native-components';
import { Alert, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { SessionMcpClient } from '../../../types/sessionMcp';

const AUTH_LABEL = (
  t: ReturnType<typeof useT>,
): Readonly<Record<SessionMcpClient['tokenEndpointAuthMethod'], string>> => {
  return {
    url_token: t('sessionMcp.ui.signedURL', 'Signed URL'),
    api_key: t('sessionMcp.ui.apiKey', 'API key'),
    client_secret_post: t('sessionMcp.ui.oauth', 'OAuth'),
  };
};

export interface SessionMcpClientsModel {
  /** Undefined while the first read is in flight. */
  clients?: SessionMcpClient[];
  loading?: boolean;
  error: string;
  busy: boolean;
  revoke: (client: SessionMcpClient) => void;
  onRetry?: () => void;
}

/** One session's MCP clients. The phone may see and revoke them; connecting new ones stays on the computer. */
export function SessionMcpClientsView({ clients, loading, error, busy, revoke, onRetry }: SessionMcpClientsModel) {
  const t = useT();
  const isLoading = loading ?? (clients === undefined && !error);
  const confirmRevoke = (client: SessionMcpClient) => {
    Alert.alert(
      t('sessionMcp.ui.revokeClientTitle', 'Revoke {value1}?', { value1: client.name }),
      t(
        'sessionMcp.ui.revokeClientMessage',
        'This client loses access to this session immediately and must reconnect to use it again.',
      ),
      [
        { text: t('sessionMcp.ui.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('sessionMcp.ui.revoke_0be72', 'Revoke'),
          style: 'destructive',
          onPress: () => revoke(client),
        },
      ],
    );
  };
  return (
    <View style={styles.content}>
      {error ? (
        <View style={styles.errorRow}>
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
          {onRetry ? (
            <Button size="sm" variant="outline" disabled={busy || isLoading} onPress={onRetry}>
              {t('sessionMcp.ui.retry', 'retry')}
            </Button>
          ) : null}
        </View>
      ) : null}
      <SectionLabel>{t('sessionMcp.ui.clients', 'Clients')}</SectionLabel>
      <Panel>
        {isLoading ? (
          <Spinner color="green" label={t('sessionMcp.ui.readingMCPClients', 'Reading MCP clients')} />
        ) : null}
        {!isLoading && clients?.length === 0 ? (
          <EmptyState
            size="compact"
            surface="plain"
            title={t('sessionMcp.ui.noClientsConnected', 'No clients connected.')}
            description={t(
              'sessionMcp.ui.connectNewClientsOnYourComputerFromMenu',
              'Connect new clients on your computer from Session menu -> Connect MCP.',
            )}
          />
        ) : null}
        {!isLoading &&
          clients?.map((client) => (
            <ListRow
              key={client.clientId}
              title={client.name}
              description={[
                AUTH_LABEL(t)[client.tokenEndpointAuthMethod],
                client.routing === 'single_session'
                  ? t('sessionMcp.ui.routingSingleSession', 'Single session')
                  : t('sessionMcp.ui.routingConversation', 'Per conversation'),
                client.toolPrefix ? `${client.toolPrefix}_*` : undefined,
                client.serverId
                  ? t('sessionMcp.ui.serverTag', 'Server {value1}', { value1: client.serverId.slice(0, 8) })
                  : undefined,
              ]
                .filter(Boolean)
                .join(' · ')}
              trailing={
                <Button
                  variant="danger-outline"
                  size="sm"
                  disabled={busy}
                  onPress={() => confirmRevoke(client)}
                  accessibilityLabel={t('sessionMcp.ui.revoke', 'Revoke {value1}', { value1: client.name })}
                >
                  {t('sessionMcp.ui.revoke_0be72', 'Revoke')}
                </Button>
              }
            />
          ))}
      </Panel>
      <Text style={styles.note}>
        {t(
          'sessionMcp.ui.connectNewClientsOnYourComputerFromMenu',
          'Connect new clients on your computer from Session menu -> Connect MCP.',
        )}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing(3) },
  errorRow: { gap: theme.spacing(2), alignItems: 'flex-start' },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
  note: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
}));
