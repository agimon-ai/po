import { useT } from '@agimon-ai/po-core/native';
import {
  agentInitials,
  CheckIcon,
  ChevronDownIcon,
  Dot,
  fontOf,
  GearIcon,
  MenuIcon,
  PlusIcon,
  SectionLabel,
  UsersIcon,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface DrawerHost {
  id: string;
  label: string;
  address: string;
  online: boolean;
  statusLabel?: string;
  /** Reconnecting or waiting for the first live update. */
  connecting?: boolean;
  /** Offline because remote access reached its time limit on the computer: its owner's setting, not a failure. */
  closedAtLimit?: boolean;
  /** Sessions on this host waiting for the person. */
  waiting: number;
}

/** The menu button and current scope above a tab's title; it opens the host drawer. */
export function HostMenuButton({ label, onPress }: { label: string; onPress: () => void }) {
  const t = useT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('native.hostDrawer.button', 'Hosts: {label}', { label })}
      accessibilityHint={t('native.hostDrawer.button.hint', 'Choose which host to view')}
      onPress={onPress}
      hitSlop={8}
      style={({ pressed }) => [styles.menuButton, pressed && styles.pressed]}
    >
      <MenuIcon size={22} color="hi" />
      <Text style={styles.scope} numberOfLines={1}>
        {label}
      </Text>
      <ChevronDownIcon size={14} color="dim" />
    </Pressable>
  );
}

export interface HostDrawerProps {
  open: boolean;
  onClose: () => void;
  hosts: readonly DrawerHost[];
  /** The chosen host; absent means All hosts. */
  scope?: string;
  onScope: (hostId: string | undefined) => void;
  onAdd: () => void;
  onManage: () => void;
  /** The Po menu above the hosts: plugin rail rows, then Team. Absent hides the section. */
  menu?: ReactNode;
}

/** Slides in from the left, like Slack's workspace switcher: the Po menu, All hosts, each host, then add and manage. */
export function HostDrawer({ open, onClose, hosts, scope, onScope, onAdd, onManage, menu }: HostDrawerProps) {
  const t = useT();
  const choose = (id: string | undefined) => {
    onScope(id);
    onClose();
  };
  const online = hosts.filter((host) => host.online).length;
  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.overlay}>
        <View style={styles.panel} accessibilityViewIsModal>
          <ScrollView contentContainerStyle={styles.content}>
            {menu ? (
              <>
                {/* no-untranslated-jsx: ignore - Po brand name */}
                <SectionLabel>Po</SectionLabel>
                <View style={styles.menu}>{menu}</View>
                <View style={styles.divider} />
              </>
            ) : null}
            <SectionLabel>{t('native.hostDrawer.hosts', 'Hosts')}</SectionLabel>
            <DrawerRow
              selected={scope === undefined}
              leading={
                <View style={styles.tile(true)}>
                  <UsersIcon size={18} color="green" />
                </View>
              }
              title={t('native.hostDrawer.all', 'All hosts')}
              detail={
                hosts.length === 1
                  ? t('native.hostDrawer.countOne', '{count} host · {online} online', { count: hosts.length, online })
                  : t('native.hostDrawer.countMany', '{count} hosts · {online} online', { count: hosts.length, online })
              }
              onPress={() => choose(undefined)}
            />
            <View style={styles.divider} />
            {hosts.map((host) => (
              <DrawerRow
                key={host.id}
                selected={scope === host.id}
                muted={!host.online}
                leading={
                  <View style={styles.tile(host.online)}>
                    <Text style={styles.initials(host.online)}>{agentInitials(host.label)}</Text>
                    <View style={styles.status}>
                      <Dot tone={host.online ? 'green' : 'muted'} />
                    </View>
                  </View>
                }
                title={host.label}
                detail={
                  host.statusLabel
                    ? `${host.statusLabel} · ${host.address}`
                    : `${host.address} · ${
                        host.online
                          ? t('native.hostDrawer.connected', 'Connected')
                          : host.closedAtLimit
                            ? t('native.hostDrawer.timeLimit', 'Turned off at its time limit')
                            : host.connecting
                              ? t('native.hostDrawer.connecting', 'Connecting')
                              : t('native.hostDrawer.offline', 'Offline')
                      }`
                }
                count={host.waiting}
                onPress={() => choose(host.id)}
              />
            ))}
            <View style={styles.divider} />
            <DrawerRow
              leading={
                <View style={styles.round}>
                  <PlusIcon size={18} color="green" />
                </View>
              }
              title={t('native.hostDrawer.add', 'Add host')}
              onPress={() => {
                onClose();
                onAdd();
              }}
            />
            <DrawerRow
              leading={
                <View style={styles.round}>
                  <GearIcon size={18} color="dim" />
                </View>
              }
              title={t('native.hostDrawer.manage', 'Manage hosts')}
              onPress={() => {
                onClose();
                onManage();
              }}
            />
          </ScrollView>
        </View>
        <Pressable
          style={styles.scrim}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('native.hostDrawer.close', 'Close hosts')}
        />
      </View>
    </Modal>
  );
}

function DrawerRow({
  leading,
  title,
  detail,
  count = 0,
  selected = false,
  muted = false,
  onPress,
}: {
  leading: ReactNode;
  title: string;
  detail?: string;
  count?: number;
  selected?: boolean;
  muted?: boolean;
  onPress: () => void;
}) {
  const t = useT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={[
        title,
        detail,
        count > 0 ? t('native.hostDrawer.waiting', '{count} waiting for you', { count }) : '',
      ]
        .filter(Boolean)
        .join(', ')}
      onPress={onPress}
      style={({ pressed }) => [styles.row, selected && styles.selected, pressed && styles.pressed]}
    >
      {leading}
      <View style={styles.rowText}>
        <Text style={styles.title(muted)} numberOfLines={1}>
          {title}
        </Text>
        {detail ? (
          <Text style={styles.detail} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
      {count > 0 ? (
        <View style={styles.count}>
          <Text style={styles.countText}>{count}</Text>
        </View>
      ) : null}
      {selected ? <CheckIcon size={18} color="green" /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create((theme, rt) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    menuButton: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: theme.spacing(2),
      minHeight: 44,
    },
    scope: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      color: theme.colors.dim,
      marginLeft: theme.spacing(2),
      flexShrink: 1,
    },
    overlay: { flex: 1, flexDirection: 'row' },
    // Opacity rather than an alpha colour: on web the theme colours are CSS variables.
    scrim: { flex: 1, backgroundColor: theme.colors.deep, opacity: 0.7 },
    panel: {
      width: '82%',
      maxWidth: 360,
      backgroundColor: theme.colors.rail,
      borderTopRightRadius: theme.borderRadius.lg,
      borderBottomRightRadius: theme.borderRadius.lg,
    },
    content: {
      gap: theme.spacing(1),
      paddingHorizontal: theme.spacing(3),
      paddingTop: rt.insets.top + theme.spacing(6),
      paddingBottom: rt.insets.bottom + theme.spacing(6),
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.colors['border-soft'],
      marginVertical: theme.spacing(2),
    },
    menu: { gap: theme.spacing(2) },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      minHeight: 56,
      paddingHorizontal: theme.spacing(2),
      paddingVertical: theme.spacing(2),
      borderRadius: theme.borderRadius.md,
    },
    selected: { backgroundColor: theme.colors['tint-green'] },
    pressed: { opacity: 0.7 },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    title: (muted: boolean) => ({
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.medium,
      color: muted ? theme.colors.dim : theme.colors.hi,
    }),
    detail: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
    tile: (online: boolean) => ({
      width: 40,
      height: 40,
      borderRadius: theme.borderRadius.md,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: online ? theme.colors['tint-green'] : theme.colors['border-soft'],
    }),
    initials: (online: boolean) => ({
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.semibold,
      color: online ? theme.colors.green : theme.colors.dim,
    }),
    status: { position: 'absolute', right: -2, bottom: -2 },
    round: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    // Rose: the person's own queue, never an alarm.
    count: {
      minWidth: 24,
      paddingHorizontal: theme.spacing(1.5),
      borderRadius: theme.borderRadius.md,
      alignItems: 'center',
      borderWidth: 1,
      borderColor: theme.colors.magenta,
    },
    countText: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.magenta,
    },
  };
});
