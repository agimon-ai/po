import type { LiveBrowseExecutionFence } from '../../../utils/liveDispatch.js';
import { cdpClick, cdpFill, cdpPressKey } from './cdp-input.js';
import { liveNavigate } from './navigate.js';

/** Local only. A qualified implementation must synchronously attest the active
 * target and recording policy, without scrolling or probing arbitrary DOM. */
export interface QualifiedLiveExtension {
  check(): void;
  visiblePoint(input: Readonly<Record<string, unknown>>): { x: number; y: number } | undefined;
}

/** Never registered as a serializable tool. Skip ordinary locator preparation
 * (which can scroll), navigation waits and content-bearing result messages. */
export async function dispatchLiveExtensionWrite(
  target: QualifiedLiveExtension,
  tabId: number,
  name: 'click' | 'fill' | 'pressKey' | 'navigate',
  input: Readonly<Record<string, unknown>>,
  fence: LiveBrowseExecutionFence,
) {
  fence.check();
  const { key, url, value } = input;
  if (name === 'pressKey' && typeof key === 'string' && key) return cdpPressKey(tabId, key, [], fence);
  if (name === 'navigate' && typeof url === 'string' && ['https:', 'http:'].includes(new URL(url).protocol))
    return liveNavigate(tabId, url, fence);
  if (name === 'click' || name === 'fill') {
    const point = target.visiblePoint(input);
    if (point && [point.x, point.y].every((v) => Number.isFinite(v) && v >= 0)) {
      const { x, y } = point;
      if (name === 'click') return cdpClick(tabId, { x, y }, fence);
      if (typeof value === 'string') return cdpFill(tabId, x, y, value, fence);
    }
  }
  throw new Error('live_browse_invalid_write');
}
