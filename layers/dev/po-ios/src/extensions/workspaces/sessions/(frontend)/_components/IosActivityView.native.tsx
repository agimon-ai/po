import { useT } from '@agimon-ai/po-core/native';
import { ArrowRightIcon, Button, EmptyState, ListRow, StatusBadge, fontOf } from '@agimon-ai/po-native-components';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import { inventorySummary, ownershipLabel, ownershipTone, type IosActivityViewProps } from '../_lib/iosViewModel';

export function IosActivityView({
  devices,
  variant = 'tab',
  inventoryNote,
  build,
  details,
  notice,
  footer,
  busy,
  canOpen = false,
  onView,
  onOpenTab,
  onDownload,
  onCopy,
  onOpen,
}: IosActivityViewProps) {
  const t = useT();
  const tab = variant === 'tab';
  const groups = tab
    ? [
        {
          key: 'simulator',
          kind: 'simulator' as const,
          title: t('ios.ui.simulators', 'Simulators'),
          rows: devices.filter((device) => device.kind === 'simulator'),
        },
        {
          key: 'device',
          kind: 'device' as const,
          title: t('ios.ui.iphones', 'iPhones'),
          rows: devices.filter((device) => device.kind === 'device'),
        },
      ]
    : [{ key: 'owned', kind: 'owned' as const, title: '', rows: devices.filter((device) => device.state === 'owned') }];
  const shareDisabled = details.blocked || !!busy;
  const content = (
    <View style={tab ? styles.inventory : styles.content}>
      {inventoryNote === undefined && devices.length === 0 ? (
        <EmptyState
          testID="ios-devices-empty"
          size="inline"
          title={t('ios.ui.noIOSDevicesFound', 'No iOS devices found')}
          description={t(
            'ios.ui.poStartsASimulatorWhenItNeeds',
            'Po starts a simulator when it needs to run your app. Simulators installed with Xcode on this host, and connected iPhones, appear here.',
          )}
        />
      ) : (
        <Text style={styles.dim}>{inventoryNote ?? inventorySummary(devices, t, variant)}</Text>
      )}
      {groups.map(
        ({ key, kind, title, rows }) =>
          rows.length > 0 && (
            <View key={key} style={styles.group}>
              {title && (
                <Text accessibilityRole="header" style={styles.heading}>
                  {title}
                </Text>
              )}
              {kind === 'device' && (
                <Text style={styles.dim}>
                  {t('ios.ui.screenViewIsAvailableForSimulatorsOnly', 'Screen view is available for simulators only.')}
                </Text>
              )}
              {rows.map((device) => {
                const accessibleName = device.identity ? `${device.name} (${device.identity})` : device.name;
                return (
                  <ListRow
                    key={device.id}
                    style={styles.row}
                    title={<Text style={styles.title}>{device.name}</Text>}
                    description={
                      <View>
                        <Text style={styles.dim}>{device.detail}</Text>
                        {device.identity && <Text style={styles.dim}>{device.identity}</Text>}
                      </View>
                    }
                    trailing={
                      device.state ? (
                        <StatusBadge tone={ownershipTone(device.state)}>{ownershipLabel(device.state, t)}</StatusBadge>
                      ) : undefined
                    }
                    accessibilityLabel={
                      device.canView
                        ? t('ios.ui.viewDeviceScreen', 'View screen: {name}', { name: accessibleName })
                        : undefined
                    }
                    onPress={device.canView ? () => onView(device.id) : undefined}
                    disclosure={device.canView}
                  />
                );
              })}
            </View>
          ),
      )}
      {!tab && build && (
        <Text style={styles.dim} numberOfLines={1}>
          {t('ios.ui.latestBuildSummary', 'Latest build: {name}', { name: build.name })}
        </Text>
      )}
      {!tab && onOpenTab && (
        <Button style={styles.touch} variant="link" onPress={onOpenTab}>
          <Text style={styles.jade}>{t('ios.ui.openIos', 'Open iOS')}</Text>
          <ArrowRightIcon size={14} color="green" />
        </Button>
      )}
      {tab && build && (
        <View style={styles.build}>
          <Text accessibilityRole="header" style={styles.title}>
            {t('ios.ui.latestBuild', 'Latest build')}
          </Text>
          <Text style={styles.literal}>{build.name}</Text>
          <Text style={styles.dim}>{build.detail}</Text>
          {details.blocked ? (
            <Text style={styles.dim}>{details.note}</Text>
          ) : (
            <Text style={styles.dim}>
              {t(
                'ios.ui.linksExpireAfter10MinutesAnyoneWith',
                'Links expire after 10 minutes. Anyone with the link can download.',
              )}
            </Text>
          )}
          <View style={styles.actions}>
            <Button
              style={styles.touch}
              variant="primary"
              disabled={shareDisabled}
              loading={busy === 'download'}
              onPress={onDownload}
            >
              {busy === 'download' ? t('ios.ui.preparingLink', 'Preparing link') : details.action}
            </Button>
            {onCopy && (
              <Button
                style={styles.touch}
                variant="outline"
                disabled={shareDisabled}
                loading={busy === 'copy'}
                onPress={onCopy}
              >
                {busy === 'copy'
                  ? t('ios.ui.preparingLink', 'Preparing link')
                  : t('ios.ui.copyDownloadLink', 'Copy download link')}
              </Button>
            )}
            {canOpen && (
              <Button style={styles.touch} variant="link" onPress={onOpen}>
                {t('ios.ui.openInPo', 'Open in Po')}
              </Button>
            )}
          </View>
        </View>
      )}
      {tab && notice && (
        <Text accessibilityLiveRegion="polite" style={notice.tone === 'error' ? styles.noticeError : styles.notice}>
          {notice.text}
        </Text>
      )}
      {tab && footer && <Text style={styles.dim}>{footer}</Text>}
    </View>
  );
  return tab ? <ScrollView>{content}</ScrollView> : content;
}
const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing(4) },
  inventory: { padding: theme.spacing(4), gap: theme.spacing(5) },
  row: {
    gap: theme.spacing(1),
    paddingVertical: theme.spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  group: { gap: theme.spacing(2) },
  build: { gap: theme.spacing(3), paddingTop: theme.spacing(4), borderTopWidth: 1, borderColor: theme.colors.border },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
  jade: { color: theme.colors.green },
  touch: { minHeight: 44 },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  literal: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  notice: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.blue,
  },
  noticeError: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
}));
