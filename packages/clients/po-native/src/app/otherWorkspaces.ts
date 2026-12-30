import { Store } from '@tanstack/store';
import * as SecureStore from 'expo-secure-store';

const OTHER_WORKSPACES_KEY = 'po.other-workspaces-open';
const OPEN = '1';

/** Whether the session list's group of workspaces without sessions is open. Kept on this phone only. */
export const otherWorkspacesOpenStore = new Store(false);

export function loadOtherWorkspacesOpen(): void {
  SecureStore.getItemAsync(OTHER_WORKSPACES_KEY).then(
    (value) => {
      if (value === OPEN) otherWorkspacesOpenStore.setState(() => true);
    },
    // Unreadable means closed, the default.
    () => undefined,
  );
}

export function setOtherWorkspacesOpen(open: boolean): void {
  otherWorkspacesOpenStore.setState(() => open);
  SecureStore.setItemAsync(OTHER_WORKSPACES_KEY, open ? OPEN : '0').then(
    () => undefined,
    // Kept in memory for this run; an unsaved choice only starts closed next launch.
    () => undefined,
  );
}
