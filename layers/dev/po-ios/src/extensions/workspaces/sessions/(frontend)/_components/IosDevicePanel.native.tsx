import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import type { TransientTab } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';
import { AppState, Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { IosDeviceView as Device, IosFrameReply } from '../../../../../types/iosUi';
import type {} from '../../../../../types/unistyles.native';
import { fetchIosFrame, iosActivityPending, useIosActivity } from '../_lib/iosActivityStore.native';
import { pollIosFrames } from '../_lib/iosFrames';
import { canViewDevice } from '../_lib/iosViewModel';
import { IosDeviceView } from './IosDeviceView.native';

export function iosDeviceTab(device: Device, label = device.name): TransientTab {
  return {
    id: `ios-device-${device.id}-${device.leaseId}`,
    label,
    retainComposer: true,
    composerAside: true,
    panel: (props: WebPluginSlotProps) => (
      <IosDevicePanel key={props.sessionId} {...props} opened={device} label={label} />
    ),
  };
}

function useVisible(): boolean {
  const [visible, setVisible] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setVisible(state === 'active'));
    return () => subscription.remove();
  }, []);
  return visible;
}

export function IosDevicePanel({
  sessionId,
  opened,
  label,
  closeTransientTab,
  openConversation,
}: WebPluginSlotProps & { opened: Device; label?: string }) {
  const t = useT();
  const activity = useIosActivity(sessionId);
  const pending = activity === iosActivityPending;
  const inventoryUnknown = pending || !!activity.error || !activity.supported;
  const device = inventoryUnknown ? undefined : activity.devices.find((item) => item.id === opened.id);
  const owned = !inventoryUnknown && !!device && canViewDevice(device) && device.leaseId === opened.leaseId;
  const visible = useVisible();
  const [frame, setFrame] = useState<string>();
  const [reply, setReply] = useState<IosFrameReply>();
  const released = reply?.state === 'released' || (!inventoryUnknown && !owned);
  const unavailable = reply?.state === 'capture-unavailable';
  useEffect(() => {
    setFrame(undefined);
    if (!sessionId || !owned || !visible || released || unavailable || !opened.leaseId) return;
    return pollIosFrames(
      (since) => fetchIosFrame(sessionId, opened.leaseId!, since),
      (next) => {
        setReply(next);
        if (next.state === 'ok') setFrame(next.src);
        else if (next.state === 'released' || next.state === 'capture-unavailable' || next.state === 'error')
          setFrame(undefined);
      },
      t,
    );
  }, [sessionId, owned, visible, released, unavailable, opened.leaseId, t]);
  const status = pending
    ? t('ios.ui.checkingStatus', 'Checking status')
    : inventoryUnknown
      ? t('ios.ui.connectionUnavailable', 'Connection unavailable')
      : released
        ? t('ios.ui.deviceReleasedOrOwnershipChanged', 'Device released or ownership changed')
        : unavailable
          ? t('ios.ui.screenCaptureUnavailable', 'Screen capture unavailable')
          : !visible
            ? t('ios.ui.capturePausedWhileHidden', 'Capture paused while hidden')
            : reply?.state === 'error'
              ? t('ios.ui.connectionUnavailable', 'Connection unavailable')
              : frame
                ? t('ios.ui.updatedJustNow', 'Updated just now')
                : t('ios.ui.waitingForFirstFrame', 'Waiting for first frame');
  const placeholder = pending
    ? t('ios.ui.viewerCheckingHelp', 'Checking whether this session still holds the simulator.')
    : inventoryUnknown
      ? t(
          'ios.ui.viewerInventoryHelp',
          "Po cannot read this session's devices right now. The view resumes when it can.",
        )
      : released
        ? t(
            'ios.ui.viewerReleasedHelp',
            'This simulator is no longer held by this session. Close this view; ask Po if you need it again.',
          )
        : unavailable
          ? t('ios.ui.viewerCaptureHelp', "Po cannot capture this simulator's screen.")
          : !visible
            ? t('ios.ui.viewerHiddenHelp', 'Screen updates resume when this tab is visible.')
            : reply?.state === 'error'
              ? t('ios.ui.viewerRetryingHelp', 'Trying to reconnect.')
              : t('ios.ui.viewerConnectingHelp', 'Connecting to the simulator screen.');
  const pixels = owned && visible && !released && !unavailable ? frame : undefined;
  const title = label ?? opened.name;
  return (
    <IosDeviceView
      name={`${title}${owned && !released ? t('ios.ui.thisSession', ' · This session') : ''}`}
      status={status}
      note={
        owned && !released
          ? t('ios.ui.poControlsThisSessionsSimulator', "Po controls this session's simulator.")
          : undefined
      }
      onOpenConversation={openConversation}
      onClose={() => closeTransientTab(`ios-device-${opened.id}-${opened.leaseId}`)}
      frame={
        pixels ? (
          <Image
            accessibilityLabel={t('ios.ui.currentSimulatorScreen', 'Current simulator screen')}
            source={{ uri: pixels }}
            resizeMode="contain"
            style={styles.frame}
          />
        ) : (
          <View style={styles.empty}>
            <Text style={styles.dim}>{placeholder}</Text>
          </View>
        )
      }
    />
  );
}
const styles = StyleSheet.create((theme) => ({
  frame: { width: '100%', maxWidth: 360, aspectRatio: 9 / 19 },
  empty: { padding: theme.spacing(6) },
  dim: { color: theme.colors.dim },
}));
