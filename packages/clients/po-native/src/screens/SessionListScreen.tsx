import { t } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  EmptyState,
  fontOf,
  HostTag,
  InfoStrip,
  List,
  ListRow,
  LiveDuration,
  MessageIcon,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { RoleBadge } from '../components/RoleBadge';

export interface SessionSummary {
  id: string;
  /** An assistant's own name, otherwise the session title. */
  title: string;
  /** An assistant's position, or what kind of assistant it is. */
  role?: string;
  preview?: string;
  hostLabel?: string;
  templateLabel?: string;
  status?: string;
  /** Present while the status shows elapsed time; it ages without a re-render. */
  clock?: { label: string; since: number };
  stale?: boolean;
  inert?: boolean;
  active?: boolean;
  awaitingInput?: boolean;
  /** A persistent assistant rather than a one-off session. */
  assistant?: boolean;
  /** The workspace's coordinator assistant; implies assistant. */
  coordinator?: boolean;
  /** A resting assistant that opens to wake. */
  dormant?: boolean;
}

export interface SessionListScreenProps {
  sessions: readonly SessionSummary[];
  onOpen: (sessionId: string) => void;
  embedded?: boolean;
  connections?: readonly {
    id: string;
    label: string;
    status: string;
    ready?: boolean;
    stalled?: boolean;
    error?: string;
    description?: string;
    onRetry: () => void;
  }[];
  hosts?: { count: number; onOpen: () => void; onAdd: () => void };
}

/** Safe windowed fallback if a template fails. Host management belongs in Settings. */
export function SessionListScreen({ sessions, onOpen, hosts, connections, embedded = false }: SessionListScreenProps) {
  const row = (session: SessionSummary) => {
    const disabled = session.inert ?? session.stale;
    const kind = session.coordinator ? 'coordinator' : session.assistant ? 'assistant' : undefined;
    const dormant = kind !== undefined && session.dormant === true;
    return (
      <ListRow
        key={session.id}
        title={session.title}
        leading={
          <AgentAvatar
            name={session.title}
            seed={session.id}
            assistant={kind !== undefined}
            coordinator={kind === 'coordinator'}
            dormant={dormant}
          />
        }
        trailing={
          kind ? (
            <RoleBadge
              role={
                session.role ??
                (kind === 'coordinator'
                  ? t('native.sessionList.coordinator', 'Coordinator')
                  : t('native.sessionList.assistant', 'Assistant'))
              }
            />
          ) : undefined
        }
        selected={!session.stale && session.active}
        disabled={disabled}
        onPress={() => {
          if (!disabled) onOpen(session.id);
        }}
        accessibilityLabel={[
          session.hostLabel
            ? t('native.sessionList.openOn', 'Open {title} on {host}', {
                title: session.title,
                host: session.hostLabel,
              })
            : t('native.sessionList.open', 'Open {title}', { title: session.title }),
          kind === undefined
            ? undefined
            : (session.role ??
              (kind === 'coordinator'
                ? t('native.sessionList.coordinatorLabel', 'coordinator assistant')
                : t('native.sessionList.assistantLabel', 'assistant'))),
          dormant ? t('native.sessionList.dormantLabel', 'stopped, open to wake') : undefined,
        ]
          .filter(Boolean)
          .join(', ')}
        description={
          dormant && !session.stale ? (
            <View style={styles.details}>
              <Text style={styles.meta}>{t('native.sessionList.dormant', 'Stopped · open to wake')}</Text>
              {session.hostLabel ? <HostTag label={session.hostLabel} /> : null}
            </View>
          ) : hosts || session.stale ? (
            <View style={styles.details}>
              {!session.stale && session.clock ? (
                <LiveDuration style={styles.meta} label={session.clock.label} since={session.clock.since} />
              ) : (
                <Text style={!session.stale && session.awaitingInput ? styles.ask : styles.meta}>
                  {session.stale ? t('native.sessionList.lastKnown', 'Last known') : session.status}
                </Text>
              )}
              {session.hostLabel ? <HostTag label={session.hostLabel} /> : null}
            </View>
          ) : (
            session.preview
          )
        }
      />
    );
  };
  const notes = (
    <View style={styles.details}>
      {connections
        ?.filter(({ status }) => status !== 'connected')
        .map((host) =>
          host.status === 'connecting' && !host.stalled ? (
            <InfoStrip
              key={host.id}
              message={
                host.ready
                  ? t('native.sessionList.loadingLive', 'Loading live updates from {host}…', { host: host.label })
                  : t('native.sessionList.connecting', 'Connecting to {host}…', { host: host.label })
              }
            />
          ) : (
            <InfoStrip
              key={host.id}
              message={
                host.status === 'connecting' && host.stalled
                  ? t('native.sessionList.feedStalled', "Couldn't load live updates from {host}.", { host: host.label })
                  : host.status === 'update_required'
                    ? t('native.sessionList.updateRequired', '{host} needs an app update. Sessions are read-only.', {
                        host: host.label,
                      })
                    : t('native.sessionList.offline', '{host} is offline. Showing last known sessions.', {
                        host: host.label,
                      })
              }
              actionLabel={t('native.common.retry', 'Retry')}
              onAction={host.onRetry}
            />
          ),
        )}
    </View>
  );
  return embedded ? (
    <View>
      {notes}
      {sessions.map(row)}
    </View>
  ) : (
    <View style={styles.screen}>
      <List
        data={sessions}
        keyExtractor={(item) => item.id}
        renderItem={row}
        header={notes}
        empty={
          (connections ?? []).every(({ status }) => status === 'connected') ? (
            <EmptyState
              size="page"
              icon={<MessageIcon size={24} />}
              title={t('native.sessionList.empty', 'No sessions yet')}
              description={t(
                'native.sessionList.empty.detail',
                'Sessions you start on this phone or on your computer show here.',
              )}
            />
          ) : undefined
        }
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  connection: { gap: theme.spacing(3) },
  embedded: { gap: theme.spacing(3) },
  content: { paddingHorizontal: theme.spacing(4), gap: theme.spacing(3) },
  group: { padding: theme.spacing(4), gap: theme.spacing(3) },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  actions: { flexDirection: 'row', gap: theme.spacing(2) },
  details: { gap: theme.spacing(1) },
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
  session: { borderWidth: 1, borderColor: theme.colors['border-soft'], borderRadius: theme.borderRadius.lg },
  selected: { borderColor: theme.colors['edge-green'] },
  screen: {
    flex: 1,
    backgroundColor: theme.colors.bg,
  },
}));
