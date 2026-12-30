import type { NativeSessionView } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';
import * as SecureStore from 'expo-secure-store';

const SESSION_VIEW_KEY = 'po.session-view';

/** How the session list is arranged. Kept on this phone only. */
export const sessionViewStore = new Store<NativeSessionView>('workspaces');

export function loadSessionView(): void {
  SecureStore.getItemAsync(SESSION_VIEW_KEY).then(
    (value) => {
      if (value === 'sessions') sessionViewStore.setState(() => 'sessions');
    },
    // Unreadable means grouped by workspace, the default.
    () => undefined,
  );
}

export function setSessionView(view: NativeSessionView): void {
  sessionViewStore.setState(() => view);
  SecureStore.setItemAsync(SESSION_VIEW_KEY, view).then(
    () => undefined,
    // Kept in memory for this run; an unsaved choice only starts grouped next launch.
    () => undefined,
  );
}
