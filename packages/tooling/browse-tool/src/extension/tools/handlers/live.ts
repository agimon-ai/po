import type { CallToolResult } from '../../protocol/messages.js';
import type { ToolContext } from './index.js';
import { getActiveRecordingTabId, withLiveInspection } from './recording.js';

// Injected in the isolated world. Never traverse frames, return text, attributes or
// field values, run page selectors, mark references or maintain a diff baseline.
export async function viewportControls() {
  if (!document.hasFocus() || document.visibilityState !== 'visible' || window.visualViewport?.scale !== 1) return null;
  const result: {
    tagName: string;
    role: string;
    field: { topRect: { x: number; y: number; width: number; height: number } };
  }[] = [];
  // IntersectionObserver v2 additionally considers clipping, opacity, filters and
  // overlays (including overlays with pointer-events:none). Never fall back to
  // ordinary layout visibility on browsers without visibility tracking.
  const candidates = Array.from(document.querySelectorAll('button,a[href],summary')).slice(0, 500);
  if (!candidates.length) return result;
  const entries = await new Promise<IntersectionObserverEntry[]>((resolve) => {
    const options = { trackVisibility: true, delay: 100, threshold: 1 };
    const observer = new IntersectionObserver((items) => {
      clearTimeout(timeout);
      observer.disconnect();
      resolve(items);
    }, options);
    const timeout = setTimeout(() => {
      observer.disconnect();
      resolve([]);
    }, 500);
    for (const candidate of candidates) observer.observe(candidate);
  });
  if (!document.hasFocus() || document.visibilityState !== 'visible') return null;
  for (const entry of entries) {
    if (!('isVisible' in entry) || entry.isVisible !== true || entry.intersectionRatio !== 1) continue;
    const element = entry.target;
    if (result.length >= 100) break;
    if (element.closest('[hidden],[inert],[aria-hidden=true],[contenteditable],[data-private],[data-sensitive]'))
      continue;
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true }))
      continue;
    const rect = element.getBoundingClientRect();
    const { left, top, right, bottom, width, height } = rect;
    const previous = entry.boundingClientRect;
    if (previous.left !== left || previous.top !== top || previous.width !== width || previous.height !== height)
      continue;
    if (
      width < 2 ||
      height < 2 ||
      left < 0 ||
      top < 0 ||
      right > document.documentElement.clientWidth ||
      bottom > document.documentElement.clientHeight
    )
      continue;
    const visible = [left + 0.5, left + width / 2, right - 0.5].every((x) =>
      [top + 0.5, top + height / 2, bottom - 0.5].every((y) => element.contains(document.elementFromPoint(x, y))),
    );
    if (!visible) continue;
    const tagName = element.localName;
    result.push({
      tagName,
      role: tagName === 'a' ? 'link' : 'button',
      field: { topRect: { x: left, y: top, width, height } },
    });
  }
  return result;
}

export async function liveHandler(
  args: Record<string, unknown>,
  context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  return withLiveInspection(() => inspectViewport(args, context, tabId));
}

async function inspectViewport(
  args: Record<string, unknown>,
  context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  const pageId = args.pageId;
  if (!tabId || tabId !== args.tabId || typeof pageId !== 'string')
    throw new Error('unsupported_browse_target_mapping');
  const identity = async () => {
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);
    const recording = (await getActiveRecordingTabId()) !== undefined;
    if (
      context.tabRegistry.get(pageId)?.tabId !== tabId ||
      tab.id !== tabId ||
      !tab.active ||
      tab.discarded ||
      tab.status !== 'complete' ||
      win.id !== tab.windowId ||
      !win.focused ||
      win.type !== 'normal' ||
      !['normal', 'maximized', 'fullscreen'].includes(win.state ?? '')
    )
      throw new Error('unsupported_browse_target_mapping');
    return {
      tabId,
      chromeWindowId: win.id,
      left: win.left,
      top: win.top,
      width: win.width,
      height: win.height,
      recording,
    };
  };
  const before = await identity();
  let controls;
  if (args.read === true) {
    if (before.recording && args.liveRetention !== 'record') throw new Error('live_browse_recording_active');
    const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: viewportControls });
    if (frame?.frameId !== 0 || !frame.result || JSON.stringify(before) !== JSON.stringify(await identity()))
      throw new Error('unsupported_browse_target_mapping');
    controls = frame.result;
  }
  return { content: [{ type: 'text', text: JSON.stringify({ ...before, controls }) }] };
}
