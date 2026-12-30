import { Store } from '@tanstack/store';

import type { NativeForegroundBannerPayload } from '../../services/nativePush';
import { patchStore } from './patchStore';

export interface OverlayState {
  readonly drawerOpen: boolean;
  /** In-app notices waiting to be seen, oldest first. */
  readonly notices: readonly NativeForegroundBannerPayload[];
}

/** What is drawn over the current screen, kept out of the navigation tree so a notice never re-renders it. */
export function createOverlays() {
  const store = new Store<OverlayState>({ drawerOpen: false, notices: [] });
  const patch = (next: Partial<OverlayState>) => patchStore(store, next);
  const keep = (wanted: (notice: NativeForegroundBannerPayload) => boolean) =>
    patch({ notices: store.state.notices.filter(wanted) });
  return {
    store,
    openDrawer: (): void => patch({ drawerOpen: true }),
    closeDrawer: (): void => patch({ drawerOpen: false }),
    /** Keeps only the newest eight, so a burst cannot queue minutes of banners. */
    present: (notice: NativeForegroundBannerPayload): void =>
      patch({ notices: [...store.state.notices, notice].slice(-8) }),
    dismiss: (notice: NativeForegroundBannerPayload): void => keep((entry) => entry !== notice),
    clearNotices: (): void => patch({ notices: [] }),
    forgetHost: (hostId: string): void => keep((notice) => notice.hostRef !== hostId),
  };
}
