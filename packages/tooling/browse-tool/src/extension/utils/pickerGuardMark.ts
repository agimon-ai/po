import { browseLog } from '../../utils/logger.js';

/**
 * Arms the MAIN-world file picker guard in a tab Po drives. Tabs the extension never
 * registered stay unmarked, so the person's own pages keep their file pickers.
 * A navigation drops the mark with the old document; the router marks the tab again.
 */
export function markPoDrivenTab(tabId: number): void {
  const scripting = globalThis.chrome?.scripting;
  if (tabId < 0 || !scripting) return;
  void scripting
    .executeScript({
      target: { tabId, allFrames: true },
      injectImmediately: true,
      func: () => document.documentElement?.setAttribute('data-po-picker-guard', ''),
    })
    .catch((error: unknown) => {
      // Restricted or closed pages run no page scripts that could open a picker, so the tab stays
      // unguarded; logged so a page that should have been armed can be traced.
      browseLog.warn('[po-browse] Could not arm the file picker guard', { tabId, error: String(error) });
    });
}
