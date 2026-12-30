import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetBody,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  EmptyState,
  fontOf,
} from '@agimon-ai/po-native-components';
import { deviceCategories } from '@agimon-ai/po-web-components/text';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { FieldRow } from './SettingsFields';
import { Group, Row, SectionPage, ErrorLine } from './SettingsScreen';

export interface NativeDeviceRow {
  deviceId: string;
  deviceName: string;
  description: string;
}
export interface ClientDevicesViewProps {
  hostLabel: string;
  deviceId: string;
  defaultName: string;
  name: string;
  onNameChange: (value: string) => void;
  devices: NativeDeviceRow[];
  status: 'loading' | 'ready' | 'error';
  error?: string;
  pending?: boolean;
  editing?: NativeDeviceRow;
  renameName: string;
  renameError?: string;
  onRename: (device: NativeDeviceRow) => void;
  onRenameNameChange: (value: string) => void;
  onCancel: () => void;
  onSave: () => void;
  onSaveRename: () => void;
  onRetry: () => void;
}
export function ClientDevicesView(p: ClientDevicesViewProps) {
  const t = useT();
  const invalid = !p.name.trim() || Array.from(p.name.trim()).length > 64;
  const renameInvalid = !p.renameName.trim() || Array.from(p.renameName.trim()).length > 64;
  return (
    <SectionPage
      lede={t('native.devices.lede', 'Names help you recognise where voice is active. This list belongs to {host}.', {
        host: p.hostLabel,
      })}
    >
      <Group label={t('native.devices.thisDevice', 'This device')}>
        <FieldRow
          title={t('native.devices.deviceName', 'Device name')}
          detail={t('native.devices.defaultName', 'Default: {name}. Use 1 to 64 characters.', { name: p.defaultName })}
          value={p.name}
          onChangeText={p.onNameChange}
          last
        />
        <View style={styles.actions}>
          {!p.editing && invalid ? (
            <ErrorLine>{t('native.devices.nameInvalid', 'Enter a name from 1 to 64 characters.')}</ErrorLine>
          ) : null}
          <ErrorLine>{p.error}</ErrorLine>
          <Button disabled={!!p.editing || invalid || p.pending} onPress={p.onSave}>
            {t('native.devices.saveName', 'Save name')}
          </Button>
        </View>
      </Group>
      <Group label={deviceCategories(undefined, t).names.title} hint={deviceCategories(undefined, t).names.impact}>
        {p.status === 'loading' ? (
          <Row title={t('native.devices.loading', 'Loading devices…')} last />
        ) : p.status === 'error' && !p.devices.length ? (
          // A failed load must never look like an empty one.
          <Row title={t('native.devices.loadFailed', 'Devices could not load.')} last />
        ) : !p.devices.length ? (
          <EmptyState
            size="compact"
            surface="plain"
            title={t('native.devices.empty.title', 'No devices recorded yet')}
            description={t(
              'native.devices.empty.description',
              'Phones and computers that sign in to this computer show here.',
            )}
          />
        ) : (
          p.devices.map((device, index) => (
            <Row
              key={device.deviceId}
              title={
                device.deviceName +
                (device.deviceId === p.deviceId ? t('native.devices.thisDeviceSuffix', ' · This device') : '')
              }
              description={device.description}
              last={index === p.devices.length - 1}
            >
              <DropdownMenu>
                <DropdownMenuTrigger
                  variant="ghost"
                  accessibilityLabel={t('native.devices.actionsFor', 'Actions for {name}', { name: device.deviceName })}
                >
                  •••
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem onSelect={() => p.onRename(device)}>
                    {t('native.devices.rename', 'Rename')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </Row>
          ))
        )}
        {p.status === 'error' ? (
          <Button variant="ghost" onPress={p.onRetry}>
            {t('native.common.tryAgain', 'Try again')}
          </Button>
        ) : null}
      </Group>
      <Sheet
        open={!!p.editing}
        onOpenChange={(open) => {
          if (!open && !p.pending) p.onCancel();
        }}
      >
        <SheetContent keep>
          <SheetHeader>
            <SheetTitle>
              {t('native.devices.renameTitle', 'Rename {name}', { name: p.editing?.deviceName ?? '' })}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            <SheetDescription>
              {t('native.devices.renameDescription', 'Changes the name on {host}, even while offline.', {
                host: p.hostLabel,
              })}
            </SheetDescription>
            <FieldRow
              title={t('native.devices.deviceName', 'Device name')}
              value={p.renameName}
              onChangeText={p.onRenameNameChange}
              last
            />
            <View style={styles.actions}>
              <ErrorLine>{p.renameError}</ErrorLine>
              <Button disabled={renameInvalid || p.pending} onPress={p.onSaveRename}>
                {t('native.devices.saveName', 'Save name')}
              </Button>
              <Button variant="ghost" disabled={p.pending} onPress={p.onCancel}>
                {t('native.common.cancel', 'Cancel')}
              </Button>
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
      <Text style={styles.note}>
        {t('native.devices.lastSeenNote', 'Last seen does not confirm a live connection.')}
      </Text>
    </SectionPage>
  );
}
const styles = StyleSheet.create((theme) => ({
  actions: { padding: 16, gap: 12 },
  note: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.sans), fontSize: 12 },
}));
