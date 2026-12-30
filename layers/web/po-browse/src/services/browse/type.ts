import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';

/** Pick one: `uid` from `snapshot()`, `role` with `name`, `label`, `text`, `selector` or `xpath`. */
export interface PoBrowseTarget {
  uid?: string;
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  selector?: string;
  xpath?: string;
  exact?: boolean;
}

export type PoBrowseLaunchInput = { mode: 'extension'; url?: string } & (
  | { profileName: string; resource?: never }
  | { resource: string; profileName?: never }
);

export interface PoBrowseLaunch {
  browserId: string;
  pageId: string;
  url: string;
  mode: 'extension';
  warning?: string;
}

/** `pageId` defaults to the session's current page. */
export interface PoBrowsePageInput {
  pageId?: string;
}

export interface PoBrowseNavigateInput extends PoBrowsePageInput {
  url: string;
}

export interface PoBrowseSnapshotInput extends PoBrowsePageInput {
  /** CSS selector for a subtree. */
  root?: string;
  /** Return only the lines containing this text. */
  search?: string;
  /** Return the full tree instead of the change since the last snapshot. */
  fresh?: boolean;
}

export interface PoBrowseScreenshotInput extends PoBrowsePageInput {
  /** The whole scrollable page instead of the visible area. The Chrome extension captures the visible area only. */
  fullPage?: boolean;
  /** A page-local element reference from inspection or operation facts. Requires the same pageId. */
  ref?: string;
  /** Crop in CSS pixels; cannot be combined with ref or fullPage. */
  clip?: PoBrowseRect;
}

export interface PoBrowseRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PoBrowseInspectInput extends PoBrowseTarget, PoBrowsePageInput {
  /** A page-local ref instead of a locator. Requires the pageId that produced it. */
  ref?: string;
}

export interface PoBrowseInspection {
  ref?: string;
  tagName: string;
  role: string;
  accessibleName?: string;
  enabled?: boolean;
  text?: string;
  textTruncated?: boolean;
  structure?: string;
  rect?: PoBrowseRect;
}

/** A base64 JPEG, ready for a model that accepts images. */
export interface PoBrowseImage {
  data: string;
  mimeType: string;
}

export interface PoBrowseClickInput extends PoBrowseTarget, PoBrowsePageInput {}

export interface PoBrowseFillInput extends PoBrowseTarget, PoBrowsePageInput {
  value: string;
}

export interface PoBrowsePressKeyInput extends PoBrowsePageInput {
  /** A key or combination, such as `Enter` or `Control+a`. */
  key: string;
}

/** Give either `selector` (waits until it is visible) or `text`. */
export interface PoBrowseWaitInput extends PoBrowsePageInput {
  selector?: string;
  text?: string;
  timeoutMs?: number;
}

export interface PoBrowseDownloadInput extends PoBrowseTarget, PoBrowsePageInput {
  /** How long to wait for the download to finish. Default 60000, at most 120000. */
  timeoutMs?: number;
  /** Largest file to keep. Default 25 MiB, at most 100 MiB. */
  maxBytes?: number;
  /** Name for the saved file without extension. It is sanitized and always ends in `.csv`. */
  filename?: string;
}

/** A CSV saved in the session's artifacts. The download URL is never returned. */
export interface PoBrowseDownload {
  path: string;
  filename: string;
  bytes: number;
  sha256: string;
  /** The page the download started from, without credentials, fragment or signature-like parameters. */
  sourceUrl: string;
}

/**
 * Same options as the native `browser.listNetworkRequests`. `captureResponseBodies: true` arms capture of JSON
 * responses under `urlPattern`, a path prefix such as `/v3/` or an absolute URL prefix on the page's own origin.
 * Arm it after the page has loaded and before the action that makes the request. `false` stops it and clears it.
 * A capture also ends with the run that armed it, so arm, trigger and read within one run.
 */
export interface PoBrowseNetworkListInput extends PoBrowsePageInput {
  captureResponseBodies?: boolean;
  urlPattern?: string;
  /** Largest body kept. Default 65536, at most 1048576. */
  maxResponseBodyBytes?: number;
  /**
   * With `captureResponseBodies: true`: keeps a private template of each GET or POST request the page makes on its own
   * origin under `urlPattern`, so `replayCapturedRequest` can fetch it again with one value changed.
   */
  replayable?: boolean;
}

/** Same options as the native `browser.getNetworkRequest`, for a `cap-N` id only. */
export interface PoBrowseNetworkRequestInput extends PoBrowsePageInput {
  requestId: string;
  includeResponseBody?: boolean;
}

export type PoBrowseResponseBody =
  | { outcome: 'ok'; text: string; bytes: number }
  | { outcome: 'pending' }
  | { outcome: 'tooLarge'; bytes?: number; limit: number }
  | { outcome: 'unsupported' | 'unavailable'; reason: string };

export interface PoBrowseNetworkCapture {
  active: boolean;
  /** Names this capture. `replayCapturedRequest` needs it. */
  captureId?: string;
  /** Only on the reply that stopped a capture: a replay in flight could not be told to stop and ends within 20 seconds. */
  cleanup?: 'cancel-failed';
  origin?: string;
  urlPattern?: string;
  maxResponseBodyBytes?: number;
  generation?: number;
  expiresAt?: string;
}

/** One value of a replayable page request that a replay may set, and nothing else about that request. */
export interface PoBrowseReplayField {
  /**
   * `query:<name>`, `form:<name>`, `json:<pointer>` into a JSON body (array indexes included), `path:<n>` for the n-th
   * path segment, or `query:<name>|json:<pointer>` into JSON carried in one query value, exactly as
   * `replayCapturedRequest` names it.
   */
  field: string;
  /** Shown only for a number or integer text. Other text is never shown. */
  value?: number | string;
  valueType: 'number' | 'numericString' | 'string';
}

/** One captured response: no request headers, cookies or post data, and a body only when asked for. */
export interface PoBrowseCapturedResponse {
  id: string;
  url: string;
  method: string;
  resourceType: string;
  timestamp?: string;
  status?: number;
  mimeType?: string;
  state: 'pending' | 'complete' | 'failed' | 'redirected';
  bytes?: number;
  responseBody?: PoBrowseResponseBody;
  /** Only on a finished HTTP 200 request of a capture armed with `replayable`. Absent means it cannot be replayed. */
  replayFields?: PoBrowseReplayField[];
}

/** The same request with one listed value set. Nothing else of the request can be named or changed. */
export interface PoBrowseReplayInput extends PoBrowsePageInput {
  captureId: string;
  /** The `cap-N` id of the observed page request. */
  requestId: string;
  /** A `replayFields` entry's `field`, exactly as listed. */
  field: string;
  /** An integer for a number field, or text up to 2048 characters for a text field. It keeps the field's type. */
  value: number | string;
}

/** One replayed page. Its body is here, never a captured entry. `used` and `remaining` count the 19 replays a capture allows. */
export interface PoBrowseReplayResult {
  captureId: string;
  requestId: string;
  field: string;
  value: number | string;
  status: number;
  mimeType?: string;
  bytes?: number;
  responseBody: Exclude<PoBrowseResponseBody, { outcome: 'pending' }>;
  used: number;
  remaining: number;
}

/** Only the capture and what it captured: the browser's ordinary request list carries headers and is not passed on. */
export interface PoBrowseNetworkList {
  capture: PoBrowseNetworkCapture;
  captured: PoBrowseCapturedResponse[];
}

/** A narrow facade over one run's session browser: no raw page, context or script access. */
export interface PoBrowseSession {
  launch(input: PoBrowseLaunchInput): Promise<PoBrowseLaunch>;
  navigate(input: PoBrowseNavigateInput): Promise<void>;
  /** Hook runs get an inline snapshot without changing the agent's diff baseline. */
  snapshot(input?: PoBrowseSnapshotInput): Promise<string>;
  /** Reads the first matching element, or null when none matches. Password values are never returned. */
  inspect(input: PoBrowseInspectInput): Promise<PoBrowseInspection | null>;
  /**
   * One image of the page. Like `browser.screenshot`, it is also saved in the session's screenshot artifacts.
   * Rejects when the browser returns no image, such as while capture is restricted after sensitive input.
   */
  screenshot(input?: PoBrowseScreenshotInput): Promise<PoBrowseImage>;
  click(input: PoBrowseClickInput): Promise<void>;
  /** Operation hooks can block the fill before it runs. */
  fill(input: PoBrowseFillInput): Promise<void>;
  pressKey(input: PoBrowsePressKeyInput): Promise<void>;
  waitFor(input: PoBrowseWaitInput): Promise<void>;
  /** Clicks the target and keeps the one CSV it downloads. Extension mode only. */
  download(input: PoBrowseDownloadInput): Promise<PoBrowseDownload>;
  /** Arms or stops response capture, and lists what was captured as metadata. Extension mode only. */
  listNetworkRequests(input?: PoBrowseNetworkListInput): Promise<PoBrowseNetworkList>;
  /** Reads one captured `cap-N` response, with its body only when `includeResponseBody` is true. */
  getNetworkRequest(input: PoBrowseNetworkRequestInput): Promise<PoBrowseCapturedResponse>;
  /**
   * Fetches a request the page made again, from inside that page, with one listed value set, and returns the
   * JSON body. One page per call, at most 19 per capture, no retry of a failed page. Extension mode only; the request
   * itself never leaves the extension.
   */
  replayCapturedRequest(input: PoBrowseReplayInput): Promise<PoBrowseReplayResult>;
  /** Closes the pages this session opened, leaving a shared browser or profile open. */
  closeOwnedPages(): Promise<void>;
}

export interface PoBrowseService {
  /**
   * Binds the caller's own run, so the session's page ownership, cancellation, unattended
   * marking and profile rules apply exactly as for `browser.*`. A run from another session is refused.
   * A hook has no run: pass `{ sessionId, signal, onDispose }` from its own context, collect the cleanups
   * `onDispose` receives, and run them when the hook is done. Such a run has no `run.operation`, so operation
   * hooks cannot review it and its session is read-only: `navigate`, `snapshot`, `inspect`, `screenshot`, `waitFor` and
   * `closeOwnedPages` work, every other member throws.
   */
  bind(run: PoCodemodeRun): PoBrowseSession;
  /** Access classification is not authorization to invoke the member. */
  resolveAccess(callName: string): { effect: 'read' | 'write' };
  /** No result unless ownership, active OS window and recording state are all verified. */
  inspectOwnedPageMeta(
    run: PoCodemodeRun,
    pageId: string,
  ): Promise<{ pageId: string; active: true; windowId: number; recording: boolean } | undefined>;
}
