import { Effect, Stream } from 'effect';
import type { Page } from 'playwright';

import type { IBrowserService } from './BrowserService.js';
import type { IPageRegistry, PageEntry } from './PageRegistry.js';
import {
  getRuntimeSuppressionId,
  isPageCaptureSuppressed,
  onCaptureSuppressed,
  suppressCapture,
} from './SensitiveInputPolicy.js';
import { SessionViewScreencast } from './SessionViewScreencast.js';
import type { ITelemetryService } from './TelemetryService.js';

/** One page an owner holds, as the live view lists it. */
export interface SessionViewPage {
  id: string;
  /** Origin plus path only. */
  url: string;
  title: string;
  /** Epoch ms of the last tool call against the page. */
  lastAccessedAt: number;
  current: boolean;
}

/** One browser with the owner's pages, or a recent crash that listed the owner. */
export interface SessionViewBrowser {
  id: string;
  profileName?: string;
  headless: boolean;
  /** Epoch ms when the browser went away without browse-tool closing it. */
  crashedAt?: number;
  pages: SessionViewPage[];
}

export type SessionViewFrameFormat = 'jpeg' | 'png';

export type SessionViewFrameResult =
  /** `seq` numbers a jpeg frame. */
  | { state: 'ok'; bytes: Uint8Array; contentType: string; seq?: number }
  /** The frame numbered `since` is still current. */
  | { state: 'unchanged'; seq: number }
  /** Missing, closed, or owned by someone else: the three look the same. */
  | { state: 'closed' }
  | { state: 'timeout' }
  /** Capture failed, or an extension-mode page, which has no frames. */
  | { state: 'error' };

/** One input from the person, with points normalized to the page viewport (0..1). */
export type SessionViewAction =
  | { kind: 'click' | 'dblclick'; x: number; y: number }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: 'key'; key: string }
  | { kind: 'type'; text: string }
  | { kind: 'back' | 'forward' | 'reload' };

export type SessionViewInteractResult =
  | { state: 'ok' }
  /** Missing, closed, or owned by someone else. */
  | { state: 'closed' }
  /** An extension-mode page, which the live view cannot drive. */
  | { state: 'unsupported' }
  /** The page received sensitive input; it stays view-only until it navigates. */
  | { state: 'locked' }
  | { state: 'invalid' }
  | { state: 'error' };

function createSessionViewKeys(): ReadonlySet<string> {
  return new Set([
    'Enter',
    'Tab',
    'Backspace',
    'Delete',
    'Escape',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Home',
    'End',
    'PageUp',
    'PageDown',
  ]);
}

/** Keys the person may press; printable characters arrive as `type`. */
export const SESSION_VIEW_KEYS: ReadonlySet<string> = createSessionViewKeys();
export const SESSION_VIEW_MAX_TEXT = 1000;
const MAX_WHEEL_DELTA = 5000;
const ACTION_TIMEOUT_MS = 5000;

/** Whether the focused element of the frame running this is a password or one-time-code field. */
function focusedFieldIsSensitive(): boolean {
  let element = document.hasFocus() ? document.activeElement : null;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (!(element instanceof HTMLInputElement)) return false;
  return element.type === 'password' || /\b(one-time-code|current-password|new-password)\b/.test(element.autocomplete);
}

/** Keystrokes into a password or code field must not pass through Po, in any frame. */
async function sensitiveFieldFocused(page: Page): Promise<boolean> {
  const checks = await Promise.all(
    // A frame that detaches mid-check holds no focus.
    page.frames().map((frame) => frame.evaluate(focusedFieldIsSensitive).catch(() => false)),
  );
  return checks.includes(true);
}

const isUnit = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;
const isDelta = (value: number) => Number.isFinite(value) && Math.abs(value) <= MAX_WHEEL_DELTA;

/** True when an action is within the bounds `interact` accepts. */
export function isSessionViewAction(action: SessionViewAction): boolean {
  switch (action.kind) {
    case 'click':
    case 'dblclick':
      return isUnit(action.x) && isUnit(action.y);
    case 'wheel':
      return isUnit(action.x) && isUnit(action.y) && isDelta(action.deltaX) && isDelta(action.deltaY);
    case 'key':
      return SESSION_VIEW_KEYS.has(action.key);
    case 'type':
      return action.text.length > 0 && action.text.length <= SESSION_VIEW_MAX_TEXT;
    case 'back':
    case 'forward':
    case 'reload':
      return true;
    default:
      return false;
  }
}

/** What the live view reads from the runtime. */
export interface SessionViewDeps {
  pageRegistry: Pick<IPageRegistry, 'get' | 'findByOwner' | 'updateMetadata'>;
  browserService: Pick<IBrowserService, 'getBrowser' | 'listRecentCrashes'>;
  telemetry: Pick<ITelemetryService, 'log'>;
}

/** One owner's browsers and page frames. Reading never counts as page activity. */
export interface SessionView {
  /** The consumer must read again at send time. A revoked frame returns no bytes. */
  subscribeFrames(
    owner: string,
    pageId: string,
    signal: AbortSignal,
    offer: (seq: number, read: () => Uint8Array | undefined) => void,
  ): Promise<void>;
  /** Undefined for a malformed owner. */
  listBrowsers(owner: string): Promise<SessionViewBrowser[] | undefined>;
  /** `since` is the frame number the caller holds; jpeg only. */
  fetchFrame(
    owner: string,
    pageId: string,
    format: SessionViewFrameFormat,
    since?: number,
  ): Promise<SessionViewFrameResult>;
  /**
   * Closes one owned page. The browser's close handler then runs the last-page policy, so a
   * profile saves its logins. False when the page is missing, foreign, or not a Playwright page.
   */
  closePage(owner: string, pageId: string): Promise<boolean>;
  /**
   * Sends one input from the person to an owned Playwright page and expires its cached frame,
   * so the next fetch shows the result. Never logs typed text or the page URL.
   */
  interact(owner: string, pageId: string, action: SessionViewAction): Promise<SessionViewInteractResult>;
}

type LivePageEntry = PageEntry & { page: NonNullable<PageEntry['page']> };

const OWNER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const METADATA_TIMEOUT_MS = 500;
const JPEG_QUALITY = 60;
const SCREENSHOT_TIMEOUT_MS = 3000;
const CONTENT_TYPES: Record<SessionViewFrameFormat, string> = { jpeg: 'image/jpeg', png: 'image/png' };

/** True when `owner` is a well-formed owner id. */
export function isSessionViewOwner(owner: string | undefined): owner is string {
  return owner !== undefined && OWNER_PATTERN.test(owner);
}

/** Origin plus path only: query strings and fragments can carry OAuth codes and tokens. */
function toViewUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return '';
  }
  if (parsed.origin !== 'null') {
    return `${parsed.origin}${parsed.pathname}`;
  }
  // about:blank keeps its path; data: and similar would put their payload there.
  return parsed.protocol === 'about:' ? `${parsed.protocol}${parsed.pathname}` : parsed.protocol;
}

/**
 * The live view over a runtime's registries. Fails closed: only exact owner matches are listed
 * or captured, and another owner's page answers exactly like a missing one.
 */
export function createSessionView(
  { pageRegistry, browserService, telemetry }: SessionViewDeps,
  lifetime?: AbortSignal,
): SessionView {
  const runtimeId = getRuntimeSuppressionId(pageRegistry);
  // One capture per page and format; concurrent callers share it.
  const inFlight = new Map<string, { page: Page; pending: Promise<Uint8Array> }>();
  const captureEpochs = new WeakMap<Page, number>();
  const screencast = new SessionViewScreencast({ quality: JPEG_QUALITY });

  const currentEpoch = (entry: PageEntry): number => (entry.page ? (captureEpochs.get(entry.page) ?? 0) : 0);

  const invalidatePageCapture = (pageId: string): void => {
    const entry = pageRegistry.get(pageId);
    if (entry?.page) captureEpochs.set(entry.page, currentEpoch(entry) + 1);
    screencast.invalidate(pageId);
    inFlight.delete(`${pageId}:jpeg`);
    inFlight.delete(`${pageId}:png`);
  };

  const isSuppressed = (entry: PageEntry): boolean => isPageCaptureSuppressed(entry.id, runtimeId, entry.page ?? entry);

  const detachSuppression = onCaptureSuppressed((event) => {
    if (event.runtimeId !== runtimeId) return;
    invalidatePageCapture(event.pageId);
  });

  if (lifetime?.aborted) detachSuppression();
  else
    lifetime?.addEventListener(
      'abort',
      () => {
        detachSuppression();
        screencast.dispose();
        inFlight.clear();
      },
      { once: true },
    );

  /** Refreshes url and title, giving up after a cap so a hung page cannot stall the listing. */
  const refreshMetadata = async (pageId: string): Promise<void> => {
    try {
      await Effect.runPromise(
        Effect.raceFirst(
          Effect.tryPromise({
            try: () => pageRegistry.updateMetadata(pageId),
            catch: (error) => ({ _tag: 'MetadataError' as const, error }),
          }),
          Effect.sleep(METADATA_TIMEOUT_MS),
        ),
      );
    } catch {
      // Documented fallback: the listing shows the last known url and title.
    }
  };

  const capture = (entry: LivePageEntry, format: SessionViewFrameFormat): Promise<Uint8Array> => {
    const key = `${entry.id}:${format}`;
    const pending = inFlight.get(key);
    if (pending?.page === entry.page) {
      return pending.pending;
    }
    const next = entry.page
      .screenshot({
        type: format,
        ...(format === 'jpeg' ? { quality: JPEG_QUALITY } : {}),
        scale: 'css',
        timeout: SCREENSHOT_TIMEOUT_MS,
      })
      .finally(() => {
        if (inFlight.get(key)?.pending === next) {
          inFlight.delete(key);
        }
      });
    inFlight.set(key, { page: entry.page, pending: next });
    return next;
  };

  return {
    async listBrowsers(owner) {
      if (!isSessionViewOwner(owner)) {
        return undefined;
      }
      const owned = pageRegistry
        .findByOwner(owner)
        .filter((entry) => entry.ownerId === owner && entry.mode === 'playwright' && entry.page);
      await Promise.all(owned.map((entry) => refreshMetadata(entry.id)));

      const browsers = new Map<string, SessionViewBrowser>();
      for (const entry of owned) {
        const instance = browserService.getBrowser(entry.browserId);
        if (!instance) {
          continue;
        }
        let view = browsers.get(instance.id);
        if (!view) {
          view = { id: instance.id, profileName: instance.profileName, headless: instance.headless ?? true, pages: [] };
          browsers.set(instance.id, view);
        }
        view.pages.push({
          id: entry.id,
          url: toViewUrl(entry.url),
          title: entry.title,
          lastAccessedAt: entry.lastAccessedAt.getTime(),
          current: instance.currentPageId === entry.id,
        });
      }

      for (const crash of browserService.listRecentCrashes()) {
        if (!crash.ownerIds.includes(owner) || browserService.getBrowser(crash.browserId)) {
          continue;
        }
        const existing = browsers.get(crash.browserId);
        if (existing?.crashedAt !== undefined && existing.crashedAt >= crash.at) {
          continue;
        }
        browsers.set(crash.browserId, {
          id: crash.browserId,
          profileName: crash.profileName,
          headless: crash.headless ?? true,
          crashedAt: crash.at,
          pages: [],
        });
      }
      return [...browsers.values()];
    },

    async subscribeFrames(owner, pageId, signal, offer) {
      const active = lifetime ? AbortSignal.any([signal, lifetime]) : signal;
      if (active.aborted || !isSessionViewOwner(owner)) return;
      const entry = pageRegistry.get(pageId);
      if (!entry?.page || entry.ownerId !== owner || entry.mode !== 'playwright' || isSuppressed(entry)) return;
      const page = entry.page;
      const epoch = currentEpoch(entry);
      let running = true;
      const valid = () => {
        const current = pageRegistry.get(pageId);
        return (
          running &&
          !active.aborted &&
          current?.page === page &&
          current.ownerId === owner &&
          current.mode === 'playwright' &&
          !page.isClosed() &&
          currentEpoch(current) === epoch &&
          !isSuppressed(current)
        );
      };
      if (!valid()) return;
      try {
        await Effect.runPromise(
          screencast.subscribe(pageId, page).pipe(
            Stream.takeWhile(valid),
            Stream.runForEach((frame) =>
              Effect.sync(() => {
                const generation = screencast.generation(pageId);
                if (generation === undefined || !valid()) return;
                offer(frame.seq, () =>
                  valid() && screencast.generation(pageId) === generation ? frame.data : undefined,
                );
              }),
            ),
          ),
          { signal: active },
        );
      } catch (error) {
        if (!active.aborted) throw error;
      } finally {
        running = false;
      }
    },

    async fetchFrame(owner, pageId, format, since) {
      if (!isSessionViewOwner(owner)) {
        return { state: 'closed' };
      }
      const entry = pageRegistry.get(pageId);
      if (!entry || entry.ownerId !== owner) {
        return { state: 'closed' };
      }
      const page = entry.page;
      if (lifetime?.aborted) return { state: 'closed' };
      const epoch = currentEpoch(entry);
      const stale = () => {
        const current = pageRegistry.get(pageId);
        return (
          lifetime?.aborted ||
          !current ||
          current.page !== page ||
          current.ownerId !== owner ||
          current.mode !== 'playwright'
        );
      };
      // No live frames from a page that received sensitive input until it navigates.
      if (entry.mode !== 'playwright' || !page || isSuppressed(entry)) {
        return { state: 'error' };
      }
      const live = { ...entry, page };
      try {
        if (format === 'png') {
          const bytes = await capture(live, format);
          if (stale()) return { state: 'closed' };
          if (currentEpoch(entry) !== epoch || isSuppressed(entry)) {
            return { state: 'error' };
          }
          return { state: 'ok', bytes, contentType: CONTENT_TYPES.png };
        }
        const frame = await screencast.frame(pageId, page, () => capture(live, format));
        if (stale()) return { state: 'closed' };
        if (currentEpoch(entry) !== epoch || isSuppressed(entry)) {
          return { state: 'error' };
        }
        if (since === frame.seq) {
          return { state: 'unchanged', seq: frame.seq };
        }
        return { state: 'ok', bytes: frame.data, contentType: CONTENT_TYPES.jpeg, seq: frame.seq };
      } catch (error) {
        const errorName = error instanceof Error ? error.name : 'Error';
        // Page id and error name only: messages can quote the page URL.
        telemetry.log('warn', 'browse-tool session-view frame capture failed', {
          attributes: { 'browse_tool.page.id': pageId, 'error.type': errorName },
        });
        if (!pageRegistry.get(pageId) || page.isClosed()) {
          return { state: 'closed' };
        }
        return errorName === 'TimeoutError' ? { state: 'timeout' } : { state: 'error' };
      }
    },

    async closePage(owner, pageId) {
      if (!isSessionViewOwner(owner)) {
        return false;
      }
      const entry = pageRegistry.get(pageId);
      if (!entry || entry.ownerId !== owner || entry.mode !== 'playwright' || !entry.page) {
        return false;
      }
      await entry.page.close();
      return true;
    },

    async interact(owner, pageId, action) {
      if (!isSessionViewOwner(owner)) {
        return { state: 'closed' };
      }
      const entry = pageRegistry.get(pageId);
      if (!entry || entry.ownerId !== owner) {
        return { state: 'closed' };
      }
      const page = entry.page;
      if (entry.mode !== 'playwright' || !page) {
        return { state: 'unsupported' };
      }
      if (page.isClosed()) {
        return { state: 'closed' };
      }
      if (isSuppressed(entry)) {
        return { state: 'locked' };
      }
      if (!isSessionViewAction(action)) {
        return { state: 'invalid' };
      }
      try {
        const at = (x: number, y: number) => {
          const size = page.viewportSize();
          if (!size) throw new Error('No viewport');
          return { x: Math.round(x * size.width), y: Math.round(y * size.height) };
        };
        switch (action.kind) {
          case 'click':
          case 'dblclick': {
            const point = at(action.x, action.y);
            await page.mouse.click(point.x, point.y, { clickCount: action.kind === 'dblclick' ? 2 : 1 });
            break;
          }
          case 'wheel': {
            const point = at(action.x, action.y);
            await page.mouse.move(point.x, point.y);
            await page.mouse.wheel(action.deltaX, action.deltaY);
            break;
          }
          case 'key':
          case 'type':
            if (await sensitiveFieldFocused(page)) {
              // The same view-only state the agent's own secret input leaves, until the page navigates.
              suppressCapture(entry.id, page, { runtimeId, pageToken: page });
              return { state: 'locked' };
            }
            if (action.kind === 'key') await page.keyboard.press(action.key);
            else await page.keyboard.insertText(action.text);
            break;
          case 'back':
            await page.goBack({ timeout: ACTION_TIMEOUT_MS });
            break;
          case 'forward':
            await page.goForward({ timeout: ACTION_TIMEOUT_MS });
            break;
          case 'reload':
            await page.reload({ timeout: ACTION_TIMEOUT_MS });
            break;
        }
        screencast.expire(pageId);
        return { state: 'ok' };
      } catch (error) {
        const errorName = error instanceof Error ? error.name : 'Error';
        // Page id, action kind and error name only: typed text and URLs stay out of telemetry.
        telemetry.log('warn', 'browse-tool session-view interaction failed', {
          attributes: { 'browse_tool.page.id': pageId, 'browse_tool.action': action.kind, 'error.type': errorName },
        });
        if (!pageRegistry.get(pageId) || page.isClosed()) {
          return { state: 'closed' };
        }
        return { state: 'error' };
      }
    },
  };
}
