import { useLayoutEffect, type ReactNode } from 'react';

import { webPluginCompositionStore } from '../lib/pluginCompositions';

/** Shows its children as they look while the host holds a staged update, and clears it on unmount. */
export function StagedUpdateReady({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    webPluginCompositionStore.setState((state) => ({ ...state, stagedUpdate: true }));
    return () => webPluginCompositionStore.setState((state) => ({ ...state, stagedUpdate: false }));
  }, []);
  return children;
}
