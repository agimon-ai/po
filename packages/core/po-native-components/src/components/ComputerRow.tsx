import { useT } from '@agimon-ai/po-core/native';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { MonitorIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { Dot } from './Dot';
import { ListRow } from './List';

export type ComputerStatus = 'connected' | 'connecting' | 'disconnected' | 'update_required';

function statusLabel(status: ComputerStatus, t: ReturnType<typeof useT>): string {
  switch (status) {
    case 'connected':
      return t('nativeComponents.computerRow.status.connected', 'Connected');
    case 'connecting':
      return t('nativeComponents.computerRow.status.connecting', 'Connecting');
    case 'disconnected':
      return t('nativeComponents.computerRow.status.disconnected', 'Offline');
    case 'update_required':
      return t('nativeComponents.computerRow.status.updateRequired', 'Needs update');
  }
}
const HOME_FOLDER = /^(\/Users|\/home)\/[^/]+(?=\/|$)/;

export interface ComputerRowProps {
  name: string;
  /** A folder on that computer, in mono with the home folder shown as `~`. */
  path?: string;
  status: ComputerStatus;
  /** Whether the row can be picked. Defaults to off unless the computer is connected. */
  disabled?: boolean;
  onPress: () => void;
}

/** One computer to pick in a sheet: its name, an optional folder, and whether it is reachable. */
export function ComputerRow({ name, path, status, disabled, onPress }: ComputerRowProps) {
  const connected = status === 'connected';
  const shortPath = path?.replace(HOME_FOLDER, '~');
  const t = useT();
  const label = statusLabel(status, t);
  return (
    <ListRow
      title={name}
      description={
        shortPath ? (
          <Text numberOfLines={1} ellipsizeMode="middle" style={styles.path}>
            {shortPath}
          </Text>
        ) : undefined
      }
      leading={
        <View style={[styles.icon, connected && styles.iconConnected]}>
          <MonitorIcon size={18} color={connected ? 'green' : 'faint'} />
        </View>
      }
      trailing={
        <View style={styles.status}>
          <Dot tone={connected ? 'green' : 'muted'} pulse={status === 'connecting'} />
          <Text style={[styles.statusLabel, connected && styles.statusConnected]}>{label}</Text>
        </View>
      }
      disabled={disabled ?? !connected}
      onPress={onPress}
      accessibilityLabel={`${name}${shortPath ? `, ${shortPath}` : ''}, ${label}`}
      style={styles.card}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    marginBottom: theme.spacing(2),
    minHeight: 64,
  },
  icon: {
    width: 36,
    height: 36,
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.panel,
  },
  iconConnected: { backgroundColor: theme.colors['tint-green'] },
  path: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  status: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  statusLabel: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  statusConnected: { color: theme.colors.green },
}));
