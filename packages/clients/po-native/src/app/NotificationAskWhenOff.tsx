import { t } from '@agimon-ai/po-core/native';
import { useIsFocused } from '@react-navigation/native';
import * as SecureStore from 'expo-secure-store';
import { useEffect, useState } from 'react';
import { AppState, Linking } from 'react-native';

import { NotificationAsk } from '../components/NotificationAsk';
import { recordNativeLog } from '../services/logExport';
import {
  getNativePushPermissionStatus,
  type NativePushPermissionSummary,
  requestNativePushPermission,
} from '../services/nativePush';

const DISMISSED_KEY = 'po.notification-ask-dismissed';
const SET = '1';

type Permission = NativePushPermissionSummary['state'];

function logFailure(event: string, error: unknown) {
  recordNativeLog('warn', event, undefined, { error: error instanceof Error ? error.message : String(error) });
}

/**
 * Asks a paired phone with notifications off to turn them on. Checked when Home loads, regains focus, or the
 * app returns from system settings. The system prompt only follows a tap, and "Not now" is remembered on this
 * phone; Settings > Notifications still offers it. Push enrollment re-runs itself when the app becomes active.
 */
export function NotificationAskWhenOff() {
  const focused = useIsFocused();
  const [permission, setPermission] = useState<Permission>();
  // Undefined until read, so a dismissed ask never flashes.
  const [dismissed, setDismissed] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    let live = true;
    SecureStore.getItemAsync(DISMISSED_KEY).then(
      (value) => {
        if (live) setDismissed((current) => current ?? value === SET);
      },
      // Unreadable only means asking again.
      () => {
        if (live) setDismissed((current) => current ?? false);
      },
    );
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!focused || dismissed !== false) return;
    let live = true;
    const check = () => {
      getNativePushPermissionStatus().then(
        (result) => {
          if (live) setPermission(result.state);
        },
        (error: unknown) => logFailure('notifications.homeAsk.checkFailed', error),
      );
    };
    check();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') check();
    });
    return () => {
      live = false;
      subscription.remove();
    };
  }, [focused, dismissed]);

  if (dismissed !== false || permission === undefined || permission === 'granted') return null;

  const enable = async () => {
    if (busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      if (permission === 'denied') await Linking.openSettings();
      else setPermission((await requestNativePushPermission()).state);
    } catch (error) {
      logFailure('notifications.homeAsk.enableFailed', error);
      setNotice(t('native.settings.notifications.requestFailed', 'Could not update notification permission.'));
    } finally {
      setBusy(false);
    }
  };
  const dismiss = () => {
    setDismissed(true);
    // Kept in memory for this run; an unsaved choice only asks again next launch.
    SecureStore.setItemAsync(DISMISSED_KEY, SET).catch(() => undefined);
  };
  return (
    <NotificationAsk
      blocked={permission === 'denied'}
      busy={busy}
      notice={notice}
      onEnable={() => void enable()}
      onDismiss={dismiss}
    />
  );
}
