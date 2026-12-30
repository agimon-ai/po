import { AgentAvatar, fontOf } from '@agimon-ai/po-native-components';
import { Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import profileAvatar from '../../../assets/po-avatars/dev.png';
import { type DesignScheme, PhoneFrame } from '../../screens/designFrame';

// The browser story shows the target layout, not the system's WidgetKit chrome.
export const meta = { title: 'Native/Design/Session Live Activity', tags: ['style-system', 'mockup', 'native'] };
export default meta;

const sessionName = 'Review component stories';
const states = [
  { label: 'Working', tone: 'work', photo: true },
  { label: 'Question waiting', tone: 'ask', photo: true },
  { label: 'Approval needed', tone: 'ask', photo: true },
  { label: 'Finished', tone: 'quiet', photo: true },
  { label: 'Status unavailable', tone: 'quiet', photo: false },
  { label: 'Status may be out of date', tone: 'quiet', photo: true },
] as const;

type Status = (typeof states)[number];

function Face({ photo, small = false }: { photo: boolean; small?: boolean }) {
  return photo ? (
    <Image source={profileAvatar} style={styles.avatar(small)} accessible accessibilityLabel="Developer profile" />
  ) : (
    <AgentAvatar name="Developer" size={small ? 'sm' : 'md'} />
  );
}

function StateLine({ status }: { status: Status }) {
  return (
    <View style={styles.stateLine}>
      <View style={styles.dot(status.tone)} />
      <Text style={styles.secondary}>{status.label}</Text>
    </View>
  );
}

function ActivityTarget({ scheme }: { scheme: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.canvas}>
        <Text style={styles.heading}>Lock Screen</Text>
        {states.map((status) => (
          <View key={status.label} style={styles.banner}>
            <Face photo={status.photo} />
            <View style={styles.summary}>
              <Text style={styles.name} numberOfLines={1}>
                {sessionName}
              </Text>
              <StateLine status={status} />
            </View>
          </View>
        ))}
        <Text style={styles.heading}>Dynamic Island</Text>
        <View style={styles.islandRow}>
          <View style={styles.island}>
            <Face photo small />
          </View>
          <View style={styles.island}>
            <Face photo small />
            <View style={styles.dot(states[0].tone)} accessible accessibilityLabel={states[0].label} />
          </View>
        </View>
        <View style={styles.expanded}>
          <Face photo />
          <View style={styles.summary}>
            <Text style={styles.name} numberOfLines={1}>
              {sessionName}
            </Text>
            <StateLine status={states[2]} />
          </View>
          <Text style={styles.secondary} accessibilityLabel="1 approval waiting">
            1
          </Text>
        </View>
      </View>
    </PhoneFrame>
  );
}

export const Playground = { render: () => <ActivityTarget scheme="dark" /> };
export const Light = { render: () => <ActivityTarget scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  canvas: { flex: 1, backgroundColor: theme.colors.bg, padding: theme.spacing(5), gap: theme.spacing(2) },
  heading: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    marginVertical: theme.spacing(2),
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  summary: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
  name: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  secondary: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  avatar: (small: boolean) => ({
    width: theme.spacing(small ? 6 : 8),
    height: theme.spacing(small ? 6 : 8),
    borderRadius: theme.borderRadius.full,
  }),
  stateLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  dot: (tone: Status['tone']) => ({
    width: theme.spacing(2),
    height: theme.spacing(2),
    borderRadius: theme.borderRadius.full,
    backgroundColor: tone === 'work' ? theme.colors.green : tone === 'ask' ? theme.colors.magenta : theme.colors.dim,
  }),
  islandRow: { flexDirection: 'row', gap: theme.spacing(3) },
  island: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: theme.spacing(11),
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.panel,
  },
  expanded: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: theme.spacing(16),
    padding: theme.spacing(4),
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
}));
function Snapshot({ scheme, stale = false }: { scheme: DesignScheme; stale?: boolean }) {
  const name = stale ? 'Developer' : 'River Chen';
  const label = stale ? 'Disconnected. Last updated at 9:41.' : '3 approvals waiting';
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.canvas}>
        <Text style={styles.heading}>Lock Screen</Text>
        <View style={styles.banner}>
          <AgentAvatar name={name} size="md" />
          <View style={styles.summary}>
            <Text style={styles.name}>{name}</Text>
            <Text style={styles.secondary}>{sessionName}</Text>
            <View style={styles.stateLine}>
              <View style={styles.dot(stale ? 'quiet' : 'ask')} />
              <Text style={styles.secondary}>{label}</Text>
            </View>
          </View>
        </View>
        <Text style={styles.heading}>Dynamic Island</Text>
        <View style={styles.expanded}>
          <AgentAvatar name={name} size="sm" />
          <Text style={styles.name}>{name}</Text>
          <Text style={styles.secondary} accessibilityLabel={label}>
            {stale ? 'Offline' : '3'}
          </Text>
        </View>
      </View>
    </PhoneFrame>
  );
}
export const StaleDisconnected = { tags: ['mockup'], render: () => <Snapshot stale scheme="light" /> };
export const StaleDisconnectedDark = { tags: ['mockup'], render: () => <Snapshot stale scheme="dark" /> };
export const ProfileRenamedApprovalCount = { tags: ['mockup'], render: () => <Snapshot scheme="light" /> };
export const ProfileRenamedApprovalCountDark = { tags: ['mockup'], render: () => <Snapshot scheme="dark" /> };
