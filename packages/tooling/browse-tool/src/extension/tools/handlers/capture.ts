/**
 * Capture Tool Handlers - screenshot, snapshot
 */

import type { AccessibilityNode } from '../../content/accessibility-tree.js';
import { type CallToolResult, ContentAction, createContentMessage } from '../../protocol/messages.js';
import { sendMessageToContentScript } from '../../utils/contentScriptInjector.js';
import { acquireDebuggerSession } from '../../utils/debuggerSession.js';
import type { ToolContext } from './index.js';

/** A rectangle in CSS pixels of the top page's viewport, as Playwright's screenshot `clip` takes it. */
export interface CaptureClip {
  x: number;
  y: number;
  width: number;
  height: number;
}

function readClip(value: unknown): CaptureClip | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  const finite = [x, y, width, height].every((part) => typeof part === 'number' && Number.isFinite(part));
  return finite && (width as number) > 0 && (height as number) > 0
    ? { x: x as number, y: y as number, width: width as number, height: height as number }
    : undefined;
}

/**
 * The device pixels `clip` covers in a capture `scale` times the viewport, cut to the capture, or undefined when
 * none of it was on screen.
 */
export function captureRegion(
  clip: CaptureClip,
  scale: number,
  capture: { width: number; height: number },
): CaptureClip | undefined {
  const left = Math.max(0, Math.floor(clip.x * scale));
  const top = Math.max(0, Math.floor(clip.y * scale));
  const right = Math.min(capture.width, Math.ceil((clip.x + clip.width) * scale));
  const bottom = Math.min(capture.height, Math.ceil((clip.y + clip.height) * scale));
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}

/** Runs in the page: scrolls a clip that is not wholly on screen into view and reports the viewport. */
async function revealClip(clip: CaptureClip): Promise<{ width: number; height: number; dx: number; dy: number }> {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const left = window.scrollX;
  const top = window.scrollY;
  if (clip.x < 0 || clip.y < 0 || clip.x + clip.width > width || clip.y + clip.height > height) {
    // Centre it; a clip taller or wider than the viewport starts at its edge instead.
    window.scrollBy({
      left: clip.width > width ? clip.x : clip.x + clip.width / 2 - width / 2,
      top: clip.height > height ? clip.y : clip.y + clip.height / 2 - height / 2,
      behavior: 'instant',
    });
    // Two frames let the scrolled page paint; a hidden window never paints, so do not wait long for it.
    await new Promise<void>((resolve) => {
      let settled = false;
      let frameId: number | undefined;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timerId !== undefined) {
          clearTimeout(timerId);
          timerId = undefined;
        }
        if (frameId !== undefined) {
          cancelAnimationFrame(frameId);
          frameId = undefined;
        }
        resolve();
      };
      timerId = setTimeout(() => {
        timerId = undefined;
        finish();
      }, 200);
      if (!settled) {
        frameId = requestAnimationFrame(() => {
          frameId = undefined;
          if (settled) return;
          frameId = requestAnimationFrame(() => {
            frameId = undefined;
            finish();
          });
        });
      }
    });
  }
  return { width, height, dx: window.scrollX - left, dy: window.scrollY - top };
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma === -1) {
    throw new Error('Expected a data URL for screenshot capture');
  }
  const header = dataUrl.slice(5, comma);
  const data = dataUrl.slice(comma + 1);
  const isBase64 = header.endsWith(';base64');
  const mimeType = (isBase64 ? header.slice(0, -7) : header).split(';')[0] || 'application/octet-stream';
  if (isBase64) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mimeType });
  }
  return new Blob([decodeURIComponent(data)], { type: mimeType });
}

/** Crops a visible-tab capture to `clip`, scaling CSS pixels by how much larger the capture is than the viewport. */
async function cropCapture(
  dataUrl: string,
  clip: CaptureClip,
  view: { width: number; dx: number; dy: number },
  mimeType: string,
  quality: number | undefined,
): Promise<string> {
  const bitmap = await createImageBitmap(dataUrlToBlob(dataUrl));
  try {
    // Device pixel ratio and page zoom both show up as this ratio.
    const scale = bitmap.width / view.width;
    const region = captureRegion({ ...clip, x: clip.x - view.dx, y: clip.y - view.dy }, scale, bitmap);
    if (!region) throw new Error('The clip is not on the visible part of the page');
    const canvas = new OffscreenCanvas(region.width, region.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas to crop the screenshot');
    context.drawImage(bitmap, region.x, region.y, region.width, region.height, 0, 0, region.width, region.height);
    const blob = await canvas.convertToBlob({
      type: mimeType,
      ...(mimeType === 'image/jpeg' && quality !== undefined ? { quality: quality / 100 } : {}),
    });
    return toBase64(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    bitmap.close();
  }
}

export async function screenshotHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  try {
    const format = ((args.format ?? args.type) as 'png' | 'jpeg') || 'png';
    const quality = args.quality as number | undefined;
    const clip = readClip(args.clip);

    // Only the top frame: clip is in its viewport, and the content script lives there.
    const view = clip
      ? (await globalThis.chrome.scripting.executeScript({ target: { tabId }, func: revealClip, args: [clip] }))[0]
          ?.result
      : undefined;
    if (clip && !view) throw new Error('Could not read the page viewport for the clip');

    // A window capture can silently switch targets when another session activates its tab.
    const release = await acquireDebuggerSession(tabId);
    let base64: string;
    try {
      const { data } = (await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
        format,
        ...(format === 'jpeg' ? { quality } : {}),
      })) as { data: string };
      base64 = data;
    } finally {
      await release();
    }

    const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
    if (clip && view)
      base64 = await cropCapture('data:' + mimeType + ';base64,' + base64, clip, view, mimeType, quality);

    return {
      content: [
        {
          type: 'image',
          data: base64,
          mimeType,
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Screenshot failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function snapshotHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  try {
    const root = typeof args.root === 'string' && args.root.trim() ? args.root.trim() : undefined;

    // Route through the content script so UIDs are registered in element-locator's
    // uidToElement map and can be resolved by subsequent click/fill calls.
    const message = createContentMessage(ContentAction.GET_SNAPSHOT, { root, peek: args.peek === true });
    const response = await sendMessageToContentScript(tabId, message);

    if (!response.success) {
      return {
        content: [{ type: 'text', text: response.error || `Snapshot failed (tabId=${tabId})` }],
        isError: true,
      };
    }

    const tree = (response.result as AccessibilityNode | undefined) ?? {
      uid: 'root',
      role: 'none',
      name: 'Empty page',
    };
    const lines: string[] = [];
    renderNode(tree, 0, lines);
    const tab = await globalThis.chrome.tabs.get(tabId);

    // Same `URL:` + indented-lines shape as Playwright mode, so the server applies
    // the same diff, search and size-threshold handling to both modes.
    return {
      content: [{ type: 'text', text: `URL: ${tab.url ?? ''}\n${lines.join('\n')}` }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: 'text', text: `Snapshot error (tabId=${tabId}): ${message}` }],
      isError: true,
    };
  }
}

/**
 * Render the tree as indented `- role "name" [uid=eN]` lines, the line format
 * Playwright's aria snapshot uses (adapted from playwriter/src/aria-snapshot.ts).
 * Unnamed generic wrappers are dropped and their children hoisted, which is most
 * of the saving over the old pretty-printed JSON.
 */
function renderNode(node: AccessibilityNode, depth: number, out: string[]): void {
  const isWrapper = node.role === 'none' && !node.name;
  if (!isWrapper) {
    const attrs = node.uid ? [`uid=${node.uid}`] : [];
    if (node.level !== undefined) attrs.push(`level=${node.level}`);
    if (node.checked !== undefined)
      attrs.push(node.checked === 'mixed' ? 'checked=mixed' : node.checked ? 'checked' : 'unchecked');
    if (node.pressed !== undefined)
      attrs.push(node.pressed === 'mixed' ? 'pressed=mixed' : node.pressed ? 'pressed' : 'unpressed');
    if (node.expanded !== undefined) attrs.push(node.expanded ? 'expanded' : 'collapsed');
    if (node.selected) attrs.push('selected');
    if (node.disabled) attrs.push('disabled');
    if (node.focused) attrs.push('focused');
    const name = node.name ? ` ${JSON.stringify(node.name)}` : '';
    out.push(`${'  '.repeat(depth)}- ${node.role}${name} [${attrs.join('] [')}]`);
  }
  for (const child of node.children ?? []) {
    renderNode(child, isWrapper ? depth : depth + 1, out);
  }
}
