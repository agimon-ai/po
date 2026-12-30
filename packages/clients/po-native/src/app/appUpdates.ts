import { Store } from '@tanstack/store';
import * as SecureStore from 'expo-secure-store';

const APP_UPDATES_KEY = 'po.app-updates-manual';
const MANUAL = '1';

/** Whether activity updates install on the next app start without asking. Kept on this phone only. */
export const autoUpdatesStore = new Store(true);

let loaded: Promise<void> | undefined;

/** Reads the preference once; an update offer awaits it so manual mode is honoured on the first check. */
export function loadAutoUpdates(): Promise<void> {
  loaded ??= SecureStore.getItemAsync(APP_UPDATES_KEY).then(
    (value) => {
      if (value === MANUAL) autoUpdatesStore.setState(() => false);
    },
    // Unreadable means automatic, the default.
    () => undefined,
  );
  return loaded;
}

export function setAutoUpdates(on: boolean): void {
  autoUpdatesStore.setState(() => on);
  SecureStore.setItemAsync(APP_UPDATES_KEY, on ? '0' : MANUAL).then(
    () => undefined,
    // Kept in memory for this run; an unsaved choice only starts automatic next launch.
    () => undefined,
  );
}
