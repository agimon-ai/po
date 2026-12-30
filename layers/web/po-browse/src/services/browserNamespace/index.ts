import {
  currentLiveRetention,
  fieldBasics,
  focusedElement,
  formFieldFacts,
  isCaptureSuppressed,
  livePage,
  type BrowseRuntime,
  type FieldBasics,
  type FormFieldFacts,
} from '@agimon-ai/po-browse-tool';
import { hasInputTemplate } from '@agimon-ai/po-config/inputTemplate';
import { isUnattended } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace, PoCodemodeOperation } from '@agimon-ai/po-core/codemode';
import type { PoOperationDeclaration, PoOperationEvidence } from '@agimon-ai/po-core/operationHook';
import { Cause, Effect, type Path } from 'effect';

import { containedLaunchInput, runProvider } from '../browseRuntime';
import type { BrowseHost } from '../browseRuntime/type';
import { formOperation, targetGuard } from '../formReview';
import type { FormInput, InspectedField } from '../formReview/type';
import { managedProfile } from '../profileBrowserAdapter';
import type { ProfileBrowser } from '../profileBrowserAdapter/type';
import { sanitizeSegment } from '../snapshotFiles';
import { BROWSER_ACCESS } from './access';
import { isLiveRun, liveMembers } from './live';
import type { BrowserMethod, BrowserPageSummary, CaptureDirectory, ToolInputSchema } from './type';

/** Spec runner, saved snippets and raw Playwright code are not part of code mode. */
export const EXCLUDED_BROWSER_TOOLS: readonly string[] = [
  'browser_run_code',
  'browser_list_snippets',
  'run_spec',
  'discover_specs',
];

/** Launch options a script may not set: they choose the command Po spawns. */
const STRIPPED_LAUNCH_OPTIONS = ['vmCommand', 'vmCommandArgs'];
const LAUNCH_TOOL = 'browser_launch';
const CLOSE_TOOL = 'browser_close';
const CLOSE_PAGE_TOOL = 'browser_close_page';
const SCREENSHOT_TOOL = 'browser_screenshot';
const START_RECORDING_TOOL = 'browser_start_recording';
const DOWNLOAD_TOOL = 'browser_download';
const LIST_NETWORK_TOOL = 'browser_list_network_requests';
const REPLAY_TOOL = 'browser_replay_captured_request';
const FILL_TOOL = 'browser_fill';
const TYPE_TOOL = 'browser_type';
const INSPECT_TOOL = 'browser_inspect_element';
/** A stop sent after the run ended needs a signal of its own, because the run's is already cancelled. */
const CAPTURE_STOP_TIMEOUT_MS = 5_000;
const REVIEW_SCREENSHOT_TIMEOUT_MS = 5_000;
/** Options Po picks itself, so declarations leave them out. Output paths go to the session's artifacts. */
const OMITTED_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  [LAUNCH_TOOL]: [...STRIPPED_LAUNCH_OPTIONS, 'strictChromeForTesting'],
  [SCREENSHOT_TOOL]: ['path'],
  [START_RECORDING_TOOL]: ['path'],
  [DOWNLOAD_TOOL]: ['downloadDirectory'],
  [LIST_NETWORK_TOOL]: ['captureId'],
};

/** Points screenshots and recordings at `dir`, whatever path the script passed. */
function captureInput(
  paths: Path.Path,
  toolName: string,
  input: Record<string, unknown>,
  dir: string,
): Record<string, unknown> {
  if (toolName === SCREENSHOT_TOOL) {
    const filename = typeof input.filename === 'string' ? input.filename : '';
    const name = sanitizeSegment(filename, `screenshot-${crypto.randomUUID()}`);
    return { ...input, path: paths.join(dir, `${name}.${input.type === 'jpeg' ? 'jpeg' : 'png'}`) };
  }
  if (toolName === START_RECORDING_TOOL)
    return { ...input, path: paths.join(dir, `recording-${crypto.randomUUID()}.webm`) };
  // A launch records only when videoDir is set; it still lands in the artifacts.
  if (toolName === LAUNCH_TOOL && input.videoDir !== undefined) return { ...input, videoDir: dir };
  return input;
}
const TOOL_PREFIX = 'browser_';
/** Filled from the session's current page when a script leaves them out. */
const PAGE_TARGET = 'pageId';
/** Element-targeting fields many tools share; declared once as `Browser.Target`. */
export const ELEMENT_TARGET_FIELDS: readonly string[] = [
  'uid',
  'role',
  'name',
  'label',
  'placeholder',
  'testId',
  'text',
  'exact',
  'selector',
  'xpath',
  'frame',
];
const BROWSER_TARGET = 'browserId';

export const NO_PAGE_MESSAGE = 'No page, call browser.launch() first';
export const FOREIGN_PAGE_MESSAGE = 'Page belongs to another session';
export const LOCKED_MESSAGE = 'Unavailable after sensitive input in this session';
export const STALE_MESSAGE = 'The session profile changed, so its pages are closed: call browser.launch() again';
export const NO_DOWNLOAD_DIRECTORY_MESSAGE =
  'Downloads need the session artifacts folder, which this session does not have';
export const STOP_NOT_ARMED_MESSAGE =
  'This run has not armed a capture on that page, so there is nothing of its own to stop. A stop never ends the capture of another run';
export const REPLAY_NOT_ARMED_MESSAGE =
  'This run did not arm that capture, so it cannot replay its requests: arm one with listNetworkRequests first';

/** Tools that read page values, scripts or traffic; refused once a profile secret was typed. */
const LOCKED_TOOLS: readonly string[] = Object.freeze([
  'browser_evaluate_script',
  'browser_inspect_element',
  'browser_expect',
  'browser_list_console_messages',
  'browser_list_network_requests',
  'browser_get_network_request',
  'browser_replay_captured_request',
]);

/**
 * Hidden by the code-mode membrane on every object a script reaches. The membrane applies one
 * name set to all objects, the namespace itself included, so names that are also `browser.*`
 * members (`close`, `newPage`, `pages`) are hidden on the live page and context here instead.
 */
export const BROWSER_DENY: readonly string[] = [
  'exposeFunction',
  'exposeBinding',
  'addInitScript',
  'route',
  'routeFromHAR',
  'routeWebSocket',
  'unroute',
  'unrouteAll',
  'newCDPSession',
  'newContext',
  'browser',
];
const HIDDEN_ON_LIVE: readonly PropertyKey[] = Object.freeze(['close', 'pages', 'newPage']);

const SUMMARY =
  'Live browser for this session: launch, snapshot, click, fill, navigate, screenshot (pass the result to image()), ' +
  'plus browser.page for Playwright calls the methods do not cover. pageId and browserId default to the current page.';

// Members both Playwright and the extension proxy implement, indented past the member column discover lists.
const LIVE_TYPES = `declare namespace Browser {
  interface Locator {
    getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): Locator;
    getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
    getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
    getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
    getByTestId(testId: string): Locator;
    locator(selector: string): Locator;
    filter(options: { hasText?: string | RegExp; has?: Locator }): Locator;
    first(): Locator;
    last(): Locator;
    nth(index: number): Locator;
    click(options?: { timeout?: number }): Promise<void>;
    fill(value: string, options?: { timeout?: number }): Promise<void>;
    type(text: string, options?: { delay?: number; timeout?: number }): Promise<void>;
    press(key: string): Promise<void>;
    hover(options?: { timeout?: number }): Promise<void>;
    selectOption(values: string | string[]): Promise<string[] | void>;
    check(): Promise<void>;
    uncheck(): Promise<void>;
    isVisible(): Promise<boolean>;
    isHidden(): Promise<boolean>;
    isEnabled(): Promise<boolean>;
    isDisabled(): Promise<boolean>;
    isChecked(): Promise<boolean>;
    textContent(): Promise<string | null>;
    innerText(): Promise<string>;
    inputValue(): Promise<string>;
    count(): Promise<number>;
    waitFor(options?: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number }): Promise<void>;
  }
  /** Playwright handles. Extension calls complete without returning a handle. */
  interface PageResponse {
    url(): string;
    ok(): boolean;
    status(): number;
    statusText(): string;
    text(): Promise<string>;
  }
  interface PageElement {
    textContent(): Promise<string | null>;
    innerText(): Promise<string>;
    click(): Promise<void>;
    dispose(): Promise<void>;
  }
  interface Page {
    goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number }): Promise<PageResponse | null | void>;
    reload(options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number }): Promise<PageResponse | null | void>;
    url(): string;
    title(): Promise<string>;
    content(): Promise<string>;
    click(selector: string, options?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number }): Promise<void>;
    fill(selector: string, value: string): Promise<void>;
    type(selector: string, text: string, options?: { delay?: number }): Promise<void>;
    hover(selector: string): Promise<void>;
    selectOption(selector: string, values: string | string[]): Promise<string[] | void>;
    textContent(selector: string): Promise<string | null>;
    innerText(selector: string): Promise<string>;
    inputValue(selector: string): Promise<string>;
    waitForSelector(selector: string, options?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeout?: number }): Promise<PageElement | null | void>;
    waitForTimeout(ms: number): Promise<void>;
    waitForResponse(url: string | RegExp, options?: { timeout?: number }): Promise<PageResponse | void>;
    getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): Locator;
    getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
    getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
    getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
    getByTestId(testId: string): Locator;
    locator(selector: string): Locator;
    context(): Context;
  }
  interface Context {
    clearCookies(): Promise<void>;
  }
  /** Pick one: uid from snapshot(), role with name, label, placeholder, testId, text, selector or xpath. */
  interface Target {
    uid?: string;
    role?: string;
    name?: string;
    label?: string;
    placeholder?: string;
    testId?: string;
    text?: string;
    exact?: boolean;
    selector?: string;
    xpath?: string;
    frame?: string;
  }
  interface Image {
    data: string;
    mimeType: string;
  }
}`;

/** The JSON the tools above return as text, written from their `successJson` calls. */
const RESULT_TYPES = `declare namespace Browser {
  type Mode = 'playwright' | 'extension' | 'vm';
  interface PageInfo {
    pageId: string;
    url: string;
    title: string;
    isActive: boolean;
    browserId: string;
    profileName?: string;
    /** ISO time. */
    createdAt: string;
  }
  interface LaunchResult {
    browserId: string;
    pageId: string;
    mode: Mode | 'stealth';
    url: string;
    /** Set when the launch fell back to another mode or the browser reported a problem. */
    warning?: string;
    /** Browser process id, outside playwright mode. */
    pid?: number;
    /** vm mode only. */
    vm?: { vncUrl: string; noVncUrl: string };
  }
  /** Without a browserId every page this session owns is closed, and only pagesRemoved and message are set. */
  interface CloseResult { closedBrowserId?: string; mode?: Mode; pagesRemoved: number; message: string }
  interface ClosePageResult {
    closedPageId: string;
    browserId: string;
    wasCurrentPage: boolean;
    newCurrentPageId?: string;
    browserKeptOpen: boolean;
    profileStateSaved?: boolean;
    message: string;
  }
  interface NewPageResult { pageId: string; url: string; title: string; browserId: string; isActive: boolean }
  interface SelectPageResult { browserId: string; pageId: string; url: string; title: string; message: string }
  interface ListPagesResult { browserId: string; currentPageId?: string; pageCount: number; pages: PageInfo[] }
  interface EmulateResult {
    success: true;
    pageId: string;
    /** Only the settings you passed, plus a note for locale, timezone and userAgent. */
    appliedSettings: {
      geolocation?: { latitude: number; longitude: number; accuracy?: number };
      offline?: boolean; colorScheme?: 'light' | 'dark' | 'no-preference'; reducedMotion?: 'reduce' | 'no-preference';
      locale?: string; localeNote?: string; timezone?: string; timezoneNote?: string;
      userAgent?: string; userAgentNote?: string;
    };
  }
  interface ExpectResult {
    /** True whenever the check ran. It does not say whether the assertion held: read passed. */
    success: true;
    assertion: string;
    selector: string | null;
    passed: boolean;
    /** Why the assertion failed. Only when passed is false. */
    failureMessage?: string;
  }
  interface HandleDialogResult { armed: true; action: 'accept' | 'dismiss'; timeout: number; promptText: string | null }
  interface ResizePageResult { success: true; viewport: { width: number; height: number } }
  interface ElementInfo {
    tagName: string;
    id: string;
    className: string;
    role: string;
    accessibleName: string;
    label: string | null;
    placeholder: string | null;
    testId: string | null;
    textContent: string;
    visible: boolean;
    enabled: boolean;
  }
  interface Rect { x: number; y: number; width: number; height: number }
  interface FieldFacts {
    inputType: string | null;
    contentEditable: boolean;
    name: string | null;
    labelText: string | null;
    /** Up to 200 characters from aria-placeholder or aria-describedby, not the field's own text. */
    hintText: string | null;
    frameOrigin: string | null;
    /** A contenteditable field's text; inputs and textareas report it as value. */
    editableText: string | null;
    selection: { start: number; end: number } | null;
    /** A bounded outline of a rich-text editor's blocks and marks. */
    outline: string | null;
    /** The field box in the top page viewport; null inside a cross-origin frame. */
    topRect: Rect | null;
  }
  interface InspectElementResult {
    pageId: string;
    selector: Target;
    matched: boolean;
    matchCount: number;
    /** Null when nothing matched. */
    element: (ElementInfo & { value: string | null; rect: Rect | null; field: FieldFacts }) | null;
  }
  interface Candidate { score: number; reasons: string[]; candidate: ElementInfo & { rect: Rect } }
  interface ResolveLocatorResult {
    pageId: string;
    selector: Target;
    totalCandidates: number;
    /** Best match first. */
    candidates: Candidate[];
  }
  /** What click and fill reject with, as JSON text in the error message, when no element matches. */
  interface ElementNotFound {
    error: string;
    pageId: string;
    selector: Target;
    totalCandidates: number;
    /** The closest elements, to retarget with. */
    candidates: Candidate[];
  }
  interface ConsoleMessage {
    id: string;
    type: string;
    text: string;
    location?: { url: string; lineNumber: number; columnNumber: number };
    timestamp: string;
  }
  interface ListConsoleMessagesResult { pageId: string; messageCount: number; messages: ConsoleMessage[] }
  interface NetworkRequestSummary {
    id: string;
    url: string;
    method: string;
    resourceType: string;
    /** Absent until the response arrives. */
    status?: number;
    statusText?: string;
    timing?: number;
    timestamp: string;
  }
  type ResponseBody =
    | { outcome: 'ok'; text: string; bytes: number }
    | { outcome: 'pending' }
    | { outcome: 'tooLarge'; bytes?: number; limit: number }
    | { outcome: 'unsupported' | 'unavailable'; reason: string };
  /** Extension mode, opt-in: armed by listNetworkRequests({ captureResponseBodies: true, urlPattern }), bound to the page origin. It ends with the run that armed it, so arm it, trigger the request and read the body in one run. */
  interface NetworkCapture {
    active: boolean;
    origin?: string;
    /** The path prefix on the page origin that selects requests. */
    urlPattern?: string;
    maxResponseBodyBytes?: number;
    /** Rises each time a same-origin page load clears what was captured. */
    generation?: number;
    expiresAt?: string;
    /** Names this capture. replayCapturedRequest needs it. */
    captureId?: string;
    /** Only on the reply that stopped a capture: a replay in flight could not be told to stop and ends by itself within 20 seconds. */
    cleanup?: 'cancel-failed';
  }
  /** One value of a replayable page request that a replay may set. value is shown only for a number or integer text. */
  interface ReplayField {
    /** 'query:<name>', 'form:<name>', 'json:<pointer>', 'path:<n>' or 'query:<name>|json:<pointer>', exactly as replayCapturedRequest names it. */
    field: string;
    value?: number | string;
    valueType: 'number' | 'numericString' | 'string';
  }
  /** One captured XHR or fetch response. It never carries request headers, cookies or post data, and no body unless getNetworkRequest asked. */
  interface CapturedResponse {
    id: string;
    url: string;
    method: string;
    resourceType: string;
    timestamp: string;
    status?: number;
    mimeType?: string;
    state: 'pending' | 'complete' | 'failed' | 'redirected';
    bytes?: number;
    responseBody?: ResponseBody;
    /** Only on a finished HTTP 200 request of a capture armed with replayable. Absent means it cannot be replayed. */
    replayFields?: ReplayField[];
  }
  /** One replayed page. The body comes back here, not as a captured entry. used and remaining count the 19 replays one capture allows. */
  interface ReplayCapturedRequestResult {
    captureId: string;
    requestId: string;
    field: string;
    value: number | string;
    status: number;
    mimeType?: string;
    bytes?: number;
    responseBody: ResponseBody;
    used: number;
    remaining: number;
  }
  interface ListNetworkRequestsResult {
    pageId: string;
    requestCount: number;
    requests: NetworkRequestSummary[];
    /** Only while capture is armed, or in the reply that stopped it. */
    capture?: NetworkCapture;
    /** Metadata only, never bodies. */
    captured?: CapturedResponse[];
  }
  interface NetworkRequest {
    id: string;
    url: string;
    method: string;
    resourceType: string;
    headers: Record<string, string>;
    postData?: string;
    timestamp: string;
    response: { status: number; statusText: string; headers: Record<string, string>; timing?: number } | null;
  }
  /** A cap-N id gives a CapturedResponse; any other id gives a NetworkRequest. */
  type NetworkRequestResult = NetworkRequest | CapturedResponse;
  interface RecordingStartedResult { started: true; browserId: string; pageId: string; outputPath: string }
  interface RecordingStoppedResult {
    stopped: true;
    browserId: string;
    pageId: string;
    outputPath: string;
    fileSizeBytes: number;
    videoBase64?: string;
  }
  interface TraceStartedResult {
    success: true;
    message: string;
    pageId: string;
    options: { name: string | null; screenshots: boolean; snapshots: boolean; sources: boolean };
  }
  interface TraceStoppedResult { success: true; message: string; pageId: string; tracePath: string; viewCommand: string }
  interface Profile {
    name: string;
    browserType: 'chromium' | 'firefox' | 'webkit';
    viewport?: { width: number; height: number };
    userAgent?: string;
    locale?: string;
    timezone?: string;
    geolocation?: { latitude: number; longitude: number };
    permissions?: string[];
    colorScheme?: 'light' | 'dark' | 'no-preference';
    headless?: boolean;
    geoip?: boolean;
    createdAt: string;
    updatedAt: string;
    lastUsedAt?: string;
  }
  interface ProfileSummary {
    name: string;
    browserType: Profile['browserType'];
    viewport: { width: number; height: number } | null;
    userAgent: string | null;
    locale: string | null;
    timezone: string | null;
    colorScheme: Profile['colorScheme'] | null;
    createdAt: string;
    updatedAt: string;
    /** Last launch; null when the profile has not been launched since Po began recording it. */
    lastUsedAt: string | null;
  }
  interface ListProfilesResult { profileCount: number; profiles: ProfileSummary[] }
  interface DeleteProfileResult { success: true; message: string }
  interface SaveProfileStateResult { profileName: string; browserId: string; saved: true }
  /** A CSV kept in the session artifacts. Extension mode only; other file types are refused. */
  interface DownloadResult { path: string; filename: string; bytes: number; sha256: string; sourceUrl: string }
}`;

/** Methods that return JSON text, and the type of that JSON. Every other method returns plain text. */
export const BROWSER_JSON_RESULTS: Readonly<Record<string, string>> = {
  browser_launch: 'LaunchResult',
  browser_close: 'CloseResult',
  browser_close_page: 'ClosePageResult',
  browser_new_page: 'NewPageResult',
  browser_select_page: 'SelectPageResult',
  browser_list_pages: 'ListPagesResult',
  browser_emulate: 'EmulateResult',
  browser_expect: 'ExpectResult',
  browser_handle_dialog: 'HandleDialogResult',
  browser_resize_page: 'ResizePageResult',
  browser_inspect_element: 'InspectElementResult',
  browser_resolve_locator: 'ResolveLocatorResult',
  browser_list_console_messages: 'ListConsoleMessagesResult',
  browser_list_network_requests: 'ListNetworkRequestsResult',
  browser_get_network_request: 'NetworkRequestResult',
  browser_replay_captured_request: 'ReplayCapturedRequestResult',
  browser_start_recording: 'RecordingStartedResult',
  browser_stop_recording: 'RecordingStoppedResult',
  browser_start_trace: 'TraceStartedResult',
  browser_stop_trace: 'TraceStoppedResult',
  browser_create_profile: 'Profile',
  browser_list_profiles: 'ListProfilesResult',
  browser_delete_profile: 'DeleteProfileResult',
  browser_save_profile_state: 'SaveProfileStateResult',
  browser_download: 'DownloadResult',
};

/** What the text of a method that has no JSON type holds, where it is not obvious. */
const TEXT_RESULTS: Readonly<Record<string, string>> = {
  browser_click: 'Rejects with JSON text of Browser.ElementNotFound when no element matches.',
  browser_fill:
    'Rejects with JSON text of Browser.ElementNotFound when no element matches. Plugin operation hooks may block input or append notes.',
  browser_type: 'Plugin operation hooks may block input or append notes.',
  browser_evaluate_script: "The script's return value as JSON, or 'undefined' when it returns nothing.",
  browser_snapshot: 'The page as an accessibility tree. A large tree is saved to a file and its path returned.',
  browser_pdf: 'A line with the path the PDF was saved to.',
};

/** `browser_close_page` becomes `closePage`. */
export function browserMethodName(toolName: string): string {
  return toolName.replace(TOOL_PREFIX, '').replace(/_([a-z])/gu, (_match, letter: string) => letter.toUpperCase());
}

/** One method per browse tool code mode exposes, in the runtime's tool order. */
export function browserMethods(runtime: Pick<BrowseRuntime, 'tools'>): BrowserMethod[] {
  return Object.values(runtime.tools)
    .map((tool) => tool.getDefinition())
    .filter((definition) => !EXCLUDED_BROWSER_TOOLS.includes(definition.name))
    .map((definition): BrowserMethod => {
      const schema = definition.inputSchema as ToolInputSchema;
      return {
        name: browserMethodName(definition.name),
        toolName: definition.name,
        schema:
          definition.name === LAUNCH_TOOL
            ? { ...schema, properties: { ...schema.properties, resource: { type: 'string' } } }
            : schema,
      };
    });
}

function union(types: readonly string[]): string {
  return [...new Set(types)].join(' | ') || 'unknown';
}

function tsType(schema: ToolInputSchema): string {
  if (schema.enum) return union(schema.enum.map((value) => JSON.stringify(value)));
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return union(variants.map(tsType));
  if (Array.isArray(schema.type)) return union(schema.type.map((type) => tsType({ ...schema, type })));
  switch (schema.type) {
    case 'string':
    case 'boolean':
    case 'null':
      return schema.type;
    case 'number':
    case 'integer':
      return 'number';
    case 'array': {
      const item = schema.items ? tsType(schema.items) : 'unknown';
      return item.includes(' ') ? `(${item})[]` : `${item}[]`;
    }
    case 'object':
      return objectType(schema, []);
    default:
      return 'unknown';
  }
}

function objectType(schema: ToolInputSchema, optional: readonly string[], omit: readonly string[] = []): string {
  if (!schema.properties) {
    const values = typeof schema.additionalProperties === 'object' ? tsType(schema.additionalProperties) : 'unknown';
    return `Record<string, ${values}>`;
  }
  // Zod lists defaulted fields as required; a caller may still leave them out.
  const required = new Set((schema.required ?? []).filter((key) => schema.properties?.[key]?.default === undefined));
  const targeted = ELEMENT_TARGET_FIELDS.every((key) => schema.properties?.[key] !== undefined);
  const fields = Object.entries(schema.properties)
    .filter(([key]) => !omit.includes(key) && !(targeted && ELEMENT_TARGET_FIELDS.includes(key) && !required.has(key)))
    .map(([key, value]) => {
      const isOptional = !required.has(key) || optional.includes(key);
      return `${key}${isOptional ? '?' : ''}: ${tsType(value)}`;
    });
  const own = fields.length === 0 ? '{}' : `{ ${fields.join('; ')} }`;
  if (!targeted) return own;
  return fields.length === 0 ? 'Browser.Target' : `Browser.Target & ${own}`;
}

function resultDoc(method: BrowserMethod): string {
  const json = BROWSER_JSON_RESULTS[method.toolName];
  if (json !== undefined) return `/** JSON text: Browser.${json} */`;
  const text = TEXT_RESULTS[method.toolName];
  return text === undefined ? '' : `/** Text. ${text} */`;
}

function signature(method: BrowserMethod): string {
  const omit = OMITTED_OPTIONS[method.toolName] ?? [];
  const options = objectType(method.schema, [PAGE_TARGET, BROWSER_TARGET], omit);
  const parameter = `options${requiredField(method, omit) ? '' : '?'}: ${options}`;
  const result = method.toolName === SCREENSHOT_TOOL ? '{ text: string; images: Browser.Image[] }' : 'string';
  const doc = resultDoc(method);
  return `${doc === '' ? '' : `  ${doc}\n`}  ${method.name}(${parameter}): Promise<${result}>;`;
}

function requiredField(method: BrowserMethod, omit: readonly string[]): boolean {
  const properties = method.schema.properties ?? {};
  return (method.schema.required ?? []).some(
    (key) =>
      !omit.includes(key) && key !== PAGE_TARGET && key !== BROWSER_TARGET && properties[key]?.default === undefined,
  );
}

/** The TypeScript `discover` shows: the live page subset, then one line per method. */
export function browserDeclarations(methods: readonly BrowserMethod[]): string {
  return [
    LIVE_TYPES,
    RESULT_TYPES,
    '/** Methods return text, not objects. "JSON text: Browser.X" means JSON.parse(await browser.method(...)) as Browser.X. screenshot also returns images for image(). */',
    'declare const browser: {',
    "  /** This session's current page. Real Playwright in playwright mode; only Browser.Page works in extension mode. */",
    '  readonly page: Browser.Page;',
    '  readonly context: Browser.Context;',
    '  resources(): string[];',
    '  /** Pages this session owns. */',
    '  pages(): { pageId: string; browserId: string; resource?: string; url: string; title: string; current: boolean }[];',
    "  /** Releases this session's pages and closes browsers no other session uses. */",
    '  closeOwnedPages(): Promise<void>;',
    ...methods.map(signature),
    '};',
  ].join('\n');
}

/** Live methods that put text into a field: page and frame `fill`/`type`, locator and handle ones, and the keyboard's. */
const LIVE_INPUT_METHODS: readonly string[] = Object.freeze(['fill', 'type', 'pressSequentially', 'insertText']);
/** Equivalent actions share a hook name across tool and live routes. Unknown live APIs remain explicitly scoped. */
const LIVE_ACTION_NAMES: Readonly<Record<string, string>> = {
  fill: 'fill',
  type: 'type',
  pressSequentially: 'type',
  insertText: 'type',
  click: 'click',
  dblclick: 'click',
  hover: 'hover',
  press: 'pressKey',
  evaluate: 'evaluateScript',
  evaluateHandle: 'evaluateScript',
  goto: 'navigate',
  reload: 'reload',
  goBack: 'goBack',
  goForward: 'goForward',
  selectOption: 'select',
  screenshot: 'screenshot',
};

const INPUT_FACTS = [
  'action',
  'origin',
  'path',
  'pageId',
  'target.ref',
  'field.kind',
  'field.inputType',
  'field.role',
  'field.label',
  'field.name',
  'field.placeholder',
];
const TARGET_FACTS = [
  'action',
  'origin',
  'path',
  'pageId',
  'target.ref',
  'target.accessibleName',
  'target.tagName',
  'target.role',
  'target.origin',
  'target.name',
  'target.label',
  'target.inputType',
];

/** What hooks receive from browser calls, for Help's `brain.operations()`. */
export function browserOperations(methods: readonly BrowserMethod[]): PoOperationDeclaration[] {
  const input = (action: 'fill' | 'type'): PoOperationDeclaration => ({
    name: `browser.${action}`,
    summary:
      `Text ${action === 'fill' ? 'that replaces' : 'typed into'} a readable text field, from browser.${action} or a live page, locator or keyboard call. ` +
      "A password or unreadable field arrives as args ['[private or unreadable input]'] with page facts only.",
    args: '[text: string]',
    facts: INPUT_FACTS,
    fields: ['content', 'recheck', 'capture', 'evidence'],
  });
  const namespaceMethods = new Map(methods.map((method) => [method.name, method]));
  const liveNames = new Set(Object.values(LIVE_ACTION_NAMES));
  const names = new Set([...namespaceMethods.keys(), ...liveNames]);
  names.delete('fill');
  names.delete('type');
  const action = (name: string): PoOperationDeclaration => {
    const method = namespaceMethods.get(name);
    const live = liveNames.has(name);
    const options =
      method && objectType(method.schema, [PAGE_TARGET, BROWSER_TARGET], OMITTED_OPTIONS[method.toolName]);
    return {
      name: `browser.${name}`,
      summary: method
        ? `browser.${name}(options), with omitted options reported as {}.${live ? ' Also emitted by the matching live Playwright calls, with their own arguments.' : ''}`
        : 'Emitted by the matching live Playwright calls, with their own arguments.',
      args: [options && `[options: ${options}]`, live && 'readonly unknown[]'].filter(Boolean).join(' | '),
      facts: TARGET_FACTS,
    };
  };
  return [
    input('fill'),
    input('type'),
    ...[...names].sort().map(action),
    {
      name: 'browser.closeOwnedPages',
      summary: 'Closes pages owned by this session, without taking an owner argument.',
      args: '[]',
      facts: TARGET_FACTS.slice(0, 4),
    },
    {
      name: 'browser.live.<method>',
      summary:
        'Name pattern, not a literal operation. Other wrapped live methods use browser.live.<actual method name>.',
      args: 'unknown[]',
      facts: TARGET_FACTS,
    },
  ];
}

/** Synchronous builders and metadata keep Playwright's chaining contract. Other live methods dispatch before running. */
const LIVE_SYNC_METHODS: ReadonlySet<string> = new Set([
  'locator',
  'frameLocator',
  'getByRole',
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByTestId',
  'getByAltText',
  'getByTitle',
  'filter',
  'first',
  'last',
  'nth',
  'and',
  'or',
  'describe',
  'context',
  'page',
  'frame',
  'mainFrame',
  'frames',
  'parentFrame',
  'childFrames',
  'name',
  'url',
  'isClosed',
  'isDetached',
  'viewportSize',
  'browser',
  'asElement',
  'toString',
]);

/** Pure Playwright locator builders safe to keep usable after sensitive input. */
const SAFE_LOCKED_LOCATOR_METHODS: ReadonlySet<string> = new Set([
  'locator',
  'frameLocator',
  'getByRole',
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByTestId',
  'getByAltText',
  'getByTitle',
  'filter',
  'first',
  'last',
  'nth',
  'and',
  'or',
  'describe',
]);

/** Normal Playwright action and navigation methods safe to keep usable (still reviewed) after sensitive input. */
const SAFE_LOCKED_ACTION_METHODS: ReadonlySet<string> = new Set([
  'click',
  'dblclick',
  'tap',
  'hover',
  'focus',
  'blur',
  'clear',
  'fill',
  'type',
  'pressSequentially',
  'insertText',
  'press',
  'check',
  'uncheck',
  'setChecked',
  'selectOption',
  'dragTo',
  'scrollIntoViewIfNeeded',
  'goto',
  'reload',
  'goBack',
  'goForward',
]);

function isSafeLockedLiveMethod(key: PropertyKey): key is string {
  return typeof key === 'string' && (SAFE_LOCKED_LOCATOR_METHODS.has(key) || SAFE_LOCKED_ACTION_METHODS.has(key));
}

function containsFunction(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === 'function') return true;
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => containsFunction(item, seen));
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype)
    return Object.values(value).some((item) => containsFunction(item, seen));
  return false;
}

/** Reviews a live call with the original object and arguments, or returns undefined to run it as is. */
type LiveDispatch = (
  real: object,
  key: string,
  args: readonly unknown[],
  perform: () => unknown,
) => Promise<unknown> | undefined;

/** What a Playwright locator or element handle offers input hooks. */
interface LiveElement {
  evaluate(fn: (element: never) => unknown, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  boundingBox(options?: { timeout?: number }): Promise<InspectedField['rect']>;
}

interface LiveFrame {
  evaluateHandle(fn: () => unknown): Promise<{ asElement(): LiveElement | null; dispose(): Promise<void> }>;
}

function hasMethod(target: object, key: string): boolean {
  return typeof (target as Record<string, unknown>)[key] === 'function';
}

function timeoutOf(options: unknown): number | undefined {
  const timeout = (options as { timeout?: unknown } | undefined)?.timeout;
  return typeof timeout === 'number' ? timeout : undefined;
}

/** Protect every live descendant, including Locator/Frame/Handle methods returned by a page. */
function guarded(
  target: object,
  overrides: Readonly<Record<string, unknown>>,
  locked: () => boolean,
  invoke: (work: () => unknown) => unknown,
  originals: WeakMap<object, object>,
  intercept?: LiveDispatch,
  allowLocked = false,
): object {
  const isAllowed = (key: PropertyKey) => allowLocked && isSafeLockedLiveMethod(key);
  const unwrap = (value: unknown, seen = new WeakMap<object, object>()): unknown => {
    if (!value || typeof value !== 'object') return value;
    const original = originals.get(value);
    if (original) return original;
    const known = seen.get(value);
    if (known) return known;
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      result.length = value.length;
      seen.set(value, result);
      value.forEach((item, index) => {
        result[index] = unwrap(item, seen);
      });
      return result;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype === null || prototype.constructor?.name === 'Object') {
      const result = Object.create(prototype) as Record<string, unknown>;
      seen.set(value, result);
      for (const [key, item] of Object.entries(value))
        Object.defineProperty(result, key, {
          value: unwrap(item, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      return result;
    }
    return value;
  };
  const wrap = (value: unknown, childAllowLocked = false, seen = new WeakMap<object, object>()): unknown => {
    if (!value || typeof value !== 'object') return value;
    const known = seen.get(value);
    if (known) return known;
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      result.length = value.length;
      seen.set(value, result);
      value.forEach((item, index) => {
        result[index] = wrap(item, childAllowLocked, seen);
      });
      return result;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date) return value;
    const prototype = Object.getPrototypeOf(value);
    if (
      (prototype === null || prototype === Object.prototype) &&
      !Object.values(value).some((item) => typeof item === 'function')
    ) {
      const result = Object.create(prototype) as Record<string, unknown>;
      seen.set(value, result);
      for (const [key, item] of Object.entries(value))
        Object.defineProperty(result, key, {
          value: wrap(item, childAllowLocked, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      return result;
    }
    const result = guarded(value, {}, locked, invoke, originals, intercept, childAllowLocked);
    seen.set(value, result);
    return result;
  };
  const proxy = new Proxy(target, {
    get(real, key) {
      if (locked() && !isAllowed(key)) {
        // Host tracking and Promise resolution probe `then` on synchronous locator returns.
        if (allowLocked && key === 'then') return undefined;
        throw new Error(LOCKED_MESSAGE);
      }
      if (HIDDEN_ON_LIVE.includes(key)) return undefined;
      if (typeof key === 'string' && Object.hasOwn(overrides, key)) return overrides[key];
      const value: unknown = Reflect.get(real, key, real);
      if (typeof value !== 'function') return wrap(value, false);
      const childAllowLocked = allowLocked && typeof key === 'string' && SAFE_LOCKED_LOCATOR_METHODS.has(key);
      return (...args: unknown[]) =>
        invoke(() => {
          const callLocked = locked();
          if (callLocked && !isAllowed(key)) throw new Error(LOCKED_MESSAGE);
          if (callLocked && args.some((arg) => containsFunction(arg))) throw new Error(LOCKED_MESSAGE);
          const seen = new WeakMap<object, object>();
          const unwrapped = args.map((arg) => unwrap(arg, seen));
          const perform = () => {
            // Approval may have been pending while the profile changed.
            if (locked() && !isAllowed(key)) throw new Error(LOCKED_MESSAGE);
            return Reflect.apply(value, real, unwrapped);
          };
          const reviewed =
            typeof key === 'string' && !LIVE_SYNC_METHODS.has(key)
              ? intercept?.(real, key, unwrapped, perform)
              : undefined;
          const result: unknown = reviewed ?? perform();
          const finalize = (resolved: unknown) =>
            !childAllowLocked && (callLocked || locked()) ? undefined : wrap(resolved, childAllowLocked);
          if (result && typeof (result as { then?: unknown }).then === 'function')
            return Promise.resolve(result).then(finalize);
          return finalize(result);
        });
    },
    has: (real, key) => !HIDDEN_ON_LIVE.includes(key) && Reflect.has(real, key),
  });
  originals.set(proxy, target);
  return proxy;
}

/** The capture a list reply says is armed, or undefined when the reply names none. */
function armedCaptureId(text: string): string | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(text) as { capture?: { active?: unknown; captureId?: unknown } };
    return parsed.capture?.active === true && typeof parsed.capture.captureId === 'string'
      ? parsed.capture.captureId
      : undefined;
  } catch {
    return undefined;
  }
}

function parsedPageId(text: string): string | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(text) as { pageId?: unknown; isActive?: unknown };
    return typeof parsed.pageId === 'string' && parsed.isActive !== false ? parsed.pageId : undefined;
  } catch {
    return undefined;
  }
}

/** Tool definitions belong to the host runtime, not to an individual profile or run. */
const namespaceDescriptors = new WeakMap<
  BrowseRuntime['tools'],
  { methods: BrowserMethod[]; declarations: string; operations: PoOperationDeclaration[] }
>();

// The same registered page can be driven through distinct namespace bindings. A review that
// overlaps a write (even one restored to the same text) must not silently reuse its result.
const pageWriters = new WeakMap<object, { busy: boolean; revision: number }>();

/**
 * The `browser` namespace for one session. Every call runs as owner `po-<sessionId>`, so the
 * runtime's page ownership keeps sessions apart; `page` and `context` follow the session's current page.
 * With a profile browser, launches take the profile's binding, fill and type admit input templates,
 * and raw page access ends once a secret was typed.
 */
export function createBrowserNamespace(
  paths: Path.Path,
  host: BrowseHost,
  profile?: ProfileBrowser,
  captureDirectory?: CaptureDirectory,
  downloadDirectory?: CaptureDirectory,
  retired?: AbortSignal,
): PoCodemodeNamespace {
  const { runtime } = host;
  const locked = () => profile?.locked === true;
  const redact = (text: string) => (profile ? profile.redact(text) : text);
  let descriptors = namespaceDescriptors.get(runtime.tools);
  if (!descriptors) {
    const methods = browserMethods(runtime);
    descriptors = { methods, declarations: browserDeclarations(methods), operations: browserOperations(methods) };
    namespaceDescriptors.set(runtime.tools, descriptors);
  }
  const { methods, declarations, operations } = descriptors;
  const shared = new Map<string, string>();
  const resources = () => (host.contained ? [] : (profile?.resources?.() ?? []));
  const stale = () => {
    if (retired?.aborted || profile?.stale) return true;
    if (!shared.size) return false;
    const allowed = resources();
    return [...shared.values()].some((resource) => !allowed.includes(resource));
  };
  let currentPageId: string | undefined;
  const fieldHints = new Map<string, string>();
  return {
    name: 'browser',
    guide: 'codemode-how-to-browse',
    selfDispatch: true,
    operations,
    summary: SUMMARY,
    declarations,
    deny: BROWSER_DENY,
    access: BROWSER_ACCESS,
    bind(run) {
      retired?.throwIfAborted();
      if (isLiveRun(run)) {
        const selection = profile?.selection?.();
        return liveMembers(host, run, () => !locked() && !stale() && selection?.current() !== false);
      }
      if (currentLiveRetention() !== undefined) throw new Error('live_browse_member_not_allowed');
      const owner = `po-${run.sessionId}`;
      const livePins = new Map<string, () => void>();
      const originals = new WeakMap<object, object>();
      /** Every capture this run asked a page to arm, by the name Po gave it. Ending the run stops exactly these. */
      const armedCaptures = new Map<string, string>();
      let disposed = false;
      /**
       * Best effort and outside the sensitive-input lock, which guards reads, not this stop. A stop that cannot be
       * delivered leaves the capture to the extension's ten minute expiry, tab close or debugger detach. A capture that
       * another run armed since carries another name, so this stop leaves it alone.
       */
      const stopArmedCaptures = async () => {
        if (!armedCaptures.size) return;
        const captures = [...armedCaptures];
        armedCaptures.clear();
        await runProvider(
          Effect.forEach(
            captures,
            ([captureId, pageId]) =>
              Effect.tryPromise({
                try: (signal) =>
                  host.call(owner, LIST_NETWORK_TOOL, { pageId, captureResponseBodies: false, captureId }, signal),
                catch: (cause) => new Cause.UnknownError(cause),
              }).pipe(Effect.timeout(CAPTURE_STOP_TIMEOUT_MS), Effect.ignore),
            { concurrency: 'unbounded', discard: true },
          ),
        );
      };
      run.onDispose(async () => {
        disposed = true;
        for (const release of livePins.values()) release();
        livePins.clear();
        await stopArmedCaptures();
      });
      const settleCaptures = (pageId: string, input: Record<string, unknown>, text: string) => {
        if (input.captureResponseBodies === false) {
          // The script stopped the page's capture itself, so none of this run's remains armed there.
          for (const [captureId, page] of armedCaptures) if (page === pageId) armedCaptures.delete(captureId);
        } else if (typeof input.captureId === 'string' && armedCaptureId(text) === input.captureId) {
          // The page confirmed this capture, which replaced any earlier one of this run on it.
          for (const [captureId, page] of armedCaptures) {
            if (page === pageId && captureId !== input.captureId) armedCaptures.delete(captureId);
          }
        }
      };
      const liveGuard = (
        target: object,
        pageId: string,
        overrides: Readonly<Record<string, unknown>> = {},
        allowLocked = false,
      ) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Browser execution is disposed.');
        const entry = runtime.pageRegistry.get(pageId);
        const selection = profile?.selection?.();
        const check = () => {
          if (
            host.isOwnerClosing?.(owner) ||
            stale() ||
            selection?.current() === false ||
            !entry ||
            runtime.pageRegistry.get(pageId) !== entry ||
            entry.ownerId !== owner
          )
            throw new Error(STALE_MESSAGE);
          if (
            shared.has(entry.browserId) ||
            managedProfile(runtime.browserService?.getBrowser(entry.browserId)?.profileName)
          )
            throw new Error('Use pageId tools for a shared browser.');
          return locked();
        };
        check();
        if (!livePins.has(pageId)) livePins.set(pageId, host.pinPage(owner, pageId));
        const sanitizeError = (error: unknown): never => {
          if (error instanceof Error) {
            error.message = redact(error.message);
            throw error;
          }
          throw new Error(redact(String(error)));
        };
        return guarded(
          target,
          overrides,
          check,
          (work) => {
            run.signal.throwIfAborted();
            if (disposed) throw new Error('Browser execution is disposed.');
            try {
              const result = host.runPage(owner, pageId, work);
              if (result && typeof (result as { then?: unknown }).then === 'function')
                return Promise.resolve(result).catch(sanitizeError);
              return result;
            } catch (error) {
              return sanitizeError(error);
            }
          },
          originals,
          liveDispatch(pageId),
          allowLocked,
        );
      };
      /** Pages opened under an earlier profile selection are closed before anything else runs. */
      const fence = async (launching: boolean) => {
        retired?.throwIfAborted();
        if (!profile || !stale()) return;
        currentPageId = undefined;
        await host.closeOwnedPages(run.sessionId);
        shared.clear();
        fieldHints.clear();
        profile.released();
        profile.opened();
        if (!launching) throw new Error(STALE_MESSAGE);
      };
      /** The field a fill or type targets, or undefined when it cannot be read: no match, or locked after a secret. */
      const inspectField = async (
        input: Record<string, unknown>,
        typing: boolean,
      ): Promise<InspectedField | undefined> => {
        if (locked()) return undefined;
        const target: Record<string, unknown> = { [PAGE_TARGET]: input[PAGE_TARGET], markRef: true };
        // `type` carries the text to type in `text`, so it is not a locator there.
        for (const key of ELEMENT_TARGET_FIELDS)
          if (input[key] !== undefined && !(typing && key === 'text')) target[key] = input[key];
        try {
          const { text } = await host.call(owner, INSPECT_TOOL, target, run.signal);
          const element = (JSON.parse(text) as { element?: InspectedField | null }).element;
          return element?.field ? element : undefined;
        } catch (error) {
          if (run.signal.aborted) throw error instanceof Error ? error : new Error(String(error));
          // Documented fallback: an unreadable field goes unreviewed, and the fill or type itself reports a missing element.
          return undefined;
        }
      };
      const reviewScreenshot = async (
        pageId: unknown,
        clip?: { x: number; y: number; width: number; height: number },
      ) => {
        if (locked()) throw new Error('the browser is locked after sensitive input');
        if (typeof pageId !== 'string') throw new Error('no page to capture');
        const { text, images } = await host.call(
          owner,
          SCREENSHOT_TOOL,
          { pageId, ...(clip === undefined ? {} : { clip }), type: 'jpeg', quality: 70 },
          run.signal,
        );
        const image = images[0];
        if (!image) throw new Error(text.trim() || 'the screenshot returned no image');
        return image;
      };
      const fieldScreenshot = async (pageId: unknown, inspected: InspectedField) => {
        if (typeof pageId !== 'string') throw new Error('no page to capture');
        // Playwright's box is in the top viewport already; the extension reads the field inside its own frame.
        const extension = runtime.pageRegistry.get(pageId)?.mode === 'extension';
        const rect = extension ? inspected.field.topRect : inspected.rect;
        if (!rect) throw new Error(extension ? 'the field is inside a cross-origin frame' : 'the field has no box');
        // The extension scrolls a clip into view itself, so it keeps negative offsets.
        return reviewScreenshot(pageId, {
          x: extension ? rect.x : Math.max(0, rect.x),
          y: extension ? rect.y : Math.max(0, rect.y),
          width: Math.max(1, rect.width),
          height: Math.max(1, rect.height),
        });
      };
      /** A Playwright locator or handle, read on the original object so the probe itself is never reviewed. */
      const probeElement = (element: LiveElement, timeout: number | undefined) => {
        if (locked()) return Effect.undefined;
        const options = { timeout: timeout ?? REVIEW_SCREENSHOT_TIMEOUT_MS };
        return Effect.all(
          {
            field: Effect.tryPromise({
              try: () => element.evaluate(formFieldFacts, crypto.randomUUID(), options) as Promise<FormFieldFacts>,
              catch: (cause) => new Cause.UnknownError(cause),
            }),
            basics: Effect.tryPromise({
              try: () => element.evaluate(fieldBasics, undefined, options) as Promise<FieldBasics>,
              catch: (cause) => new Cause.UnknownError(cause),
            }),
            rect: Effect.tryPromise({
              try: () => element.boundingBox(options),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
          },
          { concurrency: 'unbounded' },
        ).pipe(
          Effect.map(({ field, basics, rect }) => ({ ...basics, rect, field })),
          // The same fallback as inspectField: the input itself reports a missing element.
          Effect.orElseSucceed(() => undefined),
        );
      };
      const inspectElement = (element: LiveElement, timeout: number | undefined): Promise<InspectedField | undefined> =>
        runProvider(probeElement(element, timeout), run.signal);
      /** The element with keyboard focus, in whichever frame has it. Playwright mode only: the extension has no keyboard. */
      const inspectFocused = async (pageId: string): Promise<InspectedField | undefined> => {
        const entry = runtime.pageRegistry.get(pageId);
        if (entry?.ownerId !== owner || locked() || isCaptureSuppressed(pageId)) return undefined;
        const page = entry.page as { frames?(): LiveFrame[] } | undefined;
        return runProvider(
          Effect.gen(function* () {
            for (const frame of page?.frames?.() ?? []) {
              const focused = yield* Effect.acquireUseRelease(
                // A frame that is detaching has no focus to report.
                Effect.tryPromise({
                  try: () => frame.evaluateHandle(focusedElement),
                  catch: (cause) => new Cause.UnknownError(cause),
                }).pipe(Effect.orElseSucceed(() => undefined)),
                (handle) => {
                  const element = handle?.asElement();
                  if (!element) return Effect.undefined;
                  // Stop at the focused element even when its field cannot be read.
                  return Effect.map(probeElement(element, undefined), (field) => ({ field }));
                },
                // Releasing the page's reference is best effort; navigation also frees it.
                (handle) =>
                  handle
                    ? Effect.ignore(
                        Effect.tryPromise({
                          try: () => handle.dispose(),
                          catch: (cause) => new Cause.UnknownError(cause),
                        }),
                      )
                    : Effect.void,
              );
              if (focused) return focused.field;
            }
            return undefined;
          }),
          run.signal,
        );
      };
      /** What a live input call types and how to read its field, or undefined for shapes review does not read. */
      const liveTarget = (real: object, key: string, args: readonly unknown[], pageId: string) => {
        const [first, second, third] = args;
        if (typeof first !== 'string') return undefined;
        const action: 'fill' | 'type' = key === 'fill' ? 'fill' : 'type';
        // Page and frame: fill(selector, value) and type(selector, text).
        if ((key === 'fill' || key === 'type') && typeof second === 'string') {
          if (runtime.pageRegistry.get(pageId)?.mode === 'extension')
            return {
              action,
              value: second,
              inspect: () => inspectField({ [PAGE_TARGET]: pageId, selector: first }, false),
            };
          if (!hasMethod(real, 'locator')) return undefined;
          // Page methods act on the first match where a locator would be strict.
          const element = (real as { locator(selector: string): { first(): LiveElement } }).locator(first).first();
          return { action, value: second, inspect: () => inspectElement(element, timeoutOf(third)) };
        }
        // The keyboard types into whatever has focus.
        if (hasMethod(real, 'insertText'))
          return key === 'type' || key === 'insertText'
            ? { action, value: first, inspect: () => inspectFocused(pageId) }
            : undefined;
        // The extension's locator resolves to a marked selector the inspect tool can read.
        if (hasMethod(real, 'resolveSelector')) {
          const proxy = real as { resolveSelector(timeout?: number): Promise<string> };
          const inspect = async () => {
            if (locked()) return undefined;
            // No match yet: the same fallback as inspectField, and the input reports it.
            const selector = await proxy.resolveSelector(timeoutOf(second)).catch(() => undefined);
            return selector === undefined ? undefined : inspectField({ [PAGE_TARGET]: pageId, selector }, false);
          };
          return { action, value: first, inspect };
        }
        if (hasMethod(real, 'evaluate') && hasMethod(real, 'boundingBox'))
          return { action, value: first, inspect: () => inspectElement(real as LiveElement, timeoutOf(second)) };
        return undefined;
      };
      /** Save screenshots only for a new approval, never for a clean call or the approved retry. */
      const captureReviewContext = async (
        pageId: unknown,
        pageUrl: string | undefined,
      ): Promise<PoOperationEvidence> => {
        const unavailable = { artifacts: [], unavailable: true };
        if (currentLiveRetention() !== undefined) return unavailable;
        if (typeof pageId !== 'string' || pageUrl === undefined || captureDirectory === undefined) return unavailable;
        const page = runtime.pageRegistry.get(pageId);
        const stillOnPage = () =>
          page !== undefined &&
          page.ownerId === owner &&
          runtime.pageRegistry.get(pageId) === page &&
          page.url === pageUrl &&
          !stale() &&
          !locked();
        if (!stillOnPage()) return unavailable;
        // An unavailable artifact directory should not prevent the person from reviewing the draft.
        const directory = await captureDirectory().catch(() => undefined);
        if (directory === undefined) return unavailable;
        const captures = [
          { label: 'Visible area screenshot', name: 'visible-area', fullPage: false },
          { label: 'Full-page screenshot', name: 'full-page', fullPage: true },
        ] as const;
        const artifacts: { path: string; label: string }[] = [];
        let failed = false;
        const id = crypto.randomUUID();
        for (const { label, name, fullPage } of captures) {
          run.signal.throwIfAborted();
          if (!stillOnPage()) return unavailable;
          // The Chrome extension can only capture the visible tab. Do not label a second viewport image full-page.
          if (fullPage && page?.mode === 'extension') continue;
          const filename = `form-review-${id}-${name}.jpeg`;
          const path = paths.join(directory, filename);
          try {
            const output = await runProvider(
              Effect.tryPromise({
                try: (signal) =>
                  host.call(owner, SCREENSHOT_TOOL, { pageId, path, type: 'jpeg', quality: 80, fullPage }, signal),
                catch: (cause) => new Cause.UnknownError(cause),
              }).pipe(Effect.timeout(REVIEW_SCREENSHOT_TIMEOUT_MS)),
              run.signal,
            );
            if (output.text.trim() === `Screenshot saved to: ${path}`)
              artifacts.push({ label, path: `${paths.basename(directory)}/${filename}` });
            else failed = true;
          } catch {
            // Keep saved artifacts and tell the person if another capture failed.
            failed = true;
            run.signal.throwIfAborted();
          }
        }
        return stillOnPage() ? { artifacts, unavailable: failed } : unavailable;
      };
      // Page identity and URL must predate the first asynchronous inspection, not just the final hook.
      const pageFence = (pageId: unknown) => {
        const page = typeof pageId === 'string' ? runtime.pageRegistry.get(pageId) : undefined;
        const url = page?.url;
        const key = page?.page ?? page;
        const state = (key && pageWriters.get(key)) ?? { busy: false, revision: 0 };
        if (key) pageWriters.set(key, state);
        const revision = state.revision;
        const current = () =>
          !disposed &&
          !stale() &&
          !run.signal.aborted &&
          state.revision === revision &&
          !state.busy &&
          (!page ||
            (page.ownerId === owner &&
              runtime.pageRegistry.get(page.id) === page &&
              (page.page ?? page) === key &&
              page.url === url));
        return {
          current,
          reserve() {
            if (!current()) throw new Error('Browser target changed during review. Inspect it again. Nothing ran.');
            state.busy = true;
            state.revision++;
            return () => {
              state.busy = false;
              state.revision++;
            };
          },
        };
      };
      const reservations = new WeakMap<PoCodemodeOperation, ReturnType<typeof pageFence>>();
      /** Patches are unsupported: closures, secret templates and enriched facts must describe the exact effect. */
      const dispatch = async <T>(operation: PoCodemodeOperation, perform: () => Promise<T>) => {
        if (run.operation === undefined) return { value: await perform(), notes: [] };
        const refusePatch = () => {
          throw new Error('Browser operation argument patches are not supported. Nothing ran.');
        };
        const call = { ...operation, redactFeedback: redact, validateArgs: refusePatch };
        let dispatched = false;
        return run.operation(call, async (args) => {
          if (args !== call.args) refusePatch();
          if (dispatched) throw new Error('This browser operation was already dispatched.');
          dispatched = true;
          if (operation.recheck && !(await operation.recheck(true)))
            throw new Error('Browser target changed during review. Inspect it again. Nothing ran.');
          run.signal.throwIfAborted();
          const release = reservations.get(operation)?.reserve();
          try {
            return await perform();
          } finally {
            release?.();
          }
        });
      };
      /** Page and resolved target metadata only, never guessed field associations or private field values. */
      const genericOperation = async (
        name: string,
        args: readonly unknown[],
        pageId: unknown,
        inspect?: () => Promise<InspectedField | undefined>,
      ): Promise<PoCodemodeOperation> => {
        const facts: Record<string, string> = { action: name.slice(name.lastIndexOf('.') + 1) };
        const entry = typeof pageId === 'string' ? runtime.pageRegistry.get(pageId) : undefined;
        const pageUrl = entry?.ownerId === owner ? entry.url : undefined;
        if (typeof pageId === 'string') facts.pageId = pageId;
        if (pageUrl) {
          try {
            const url = new URL(pageUrl);
            facts.origin = url.origin;
            facts.path = url.pathname;
          } catch {
            /* An unparseable page URL has no origin or path facts. */
          }
        }
        const fence = pageFence(pageId);
        let target: InspectedField | undefined;
        try {
          target = await inspect?.();
        } catch {
          run.signal.throwIfAborted();
          // Unusable inspection leaves a generic event, not a guessed target or an unreviewed effect.
        }
        if (target) {
          facts['target.tagName'] = target.tagName;
          facts['target.role'] = target.role;
          if (target.field.ref) facts['target.ref'] = target.field.ref;
          const editable = target.field.contentEditable || ['input', 'textarea'].includes(target.tagName);
          const name = target.field.labelText ?? (editable ? undefined : target.accessibleName);
          // safety-cap: bound operation fact label
          if (name) facts['target.accessibleName'] = redact(name.slice(0, 200));
          if (target.field.frameOrigin) facts['target.origin'] = target.field.frameOrigin;
          if (target.field.name) facts['target.name'] = target.field.name;
          if (target.field.labelText) facts['target.label'] = target.field.labelText;
          if (target.field.inputType) facts['target.inputType'] = target.field.inputType;
        }
        if (
          inspect &&
          target &&
          /^browser\.(click|dblclick|doubleClick|press|pressKey|check|uncheck|selectOption|select|hover)$/u.test(name)
        ) {
          const valid = targetGuard(target, name === 'browser.pressKey');
          const guarded = {
            name,
            args,
            facts,
            recheck: async () => fence.current() && valid(await inspect(), true) && fence.current(),
          };
          reservations.set(guarded, fence);
          return guarded;
        }
        return { name, args, facts };
      };
      /** Dispatch exactly one enriched input event, or a generic event without uninspected/private text. */
      const reviewedInput = async <T>(
        target: Pick<FormInput, 'action' | 'value' | 'inspect'>,
        pageId: unknown,
        perform: () => Promise<T>,
      ): Promise<{ value: T; notes: readonly string[] }> => {
        if (run.operation === undefined) return { value: await perform(), notes: [] };
        const pageUrl = typeof pageId === 'string' ? runtime.pageRegistry.get(pageId)?.url : undefined;
        // ponytail: inspect once even when there is no input hook; skip it when runs can list their hooks.
        const fence = pageFence(pageId);
        const call = await formOperation({
          ...target,
          pageUrl,
          pageId: typeof pageId === 'string' ? pageId : undefined,
          fieldHints,
          signal: run.signal,
          screenshot: (inspected) => fieldScreenshot(pageId, inspected),
          pageScreenshot: () => reviewScreenshot(pageId),
          evidence: () => captureReviewContext(pageId, pageUrl),
        });
        if (!call?.recheck)
          return dispatch(
            await genericOperation(`browser.${target.action}`, ['[private or unreadable input]'], pageId),
            perform,
          );
        const guarded: PoCodemodeOperation = {
          ...call,
          recheck: async (exact) => fence.current() && (await call.recheck!(exact)) && fence.current(),
        };
        reservations.set(guarded, fence);
        return dispatch(guarded, perform);
      };
      /** Live calls keep their own return value, so warnings go to the run's output as notes. */
      const liveDispatch =
        (pageId: string): LiveDispatch =>
        (real, key, args, perform) => {
          if (run.operation === undefined) return undefined;
          const input = LIVE_INPUT_METHODS.includes(key);
          const canInspect = !locked() && !isCaptureSuppressed(pageId);
          const target = input && canInspect ? liveTarget(real, key, args, pageId) : undefined;
          const inspect =
            canInspect && !input && hasMethod(real, 'evaluate') && hasMethod(real, 'boundingBox')
              ? () => inspectElement(real as LiveElement, undefined)
              : canInspect &&
                  !input &&
                  ['click', 'dblclick', 'hover', 'press', 'check', 'uncheck', 'selectOption'].includes(key) &&
                  typeof args[0] === 'string' &&
                  hasMethod(real, 'locator')
                ? () =>
                    inspectElement(
                      (real as { locator(selector: string): { first(): LiveElement } })
                        .locator(args[0] as string)
                        .first(),
                      undefined,
                    )
                : canInspect && key === 'press'
                  ? () => inspectFocused(pageId)
                  : undefined;
          const reviewed = target
            ? reviewedInput(target, pageId, async () => perform())
            : genericOperation(
                `browser.${LIVE_ACTION_NAMES[key] ?? `live.${key}`}`,
                input ? ['[private or unreadable input]'] : args,
                pageId,
                inspect,
              ).then((operation) => dispatch(operation, async () => perform()));
          return reviewed.then(({ value, notes }) => {
            for (const note of notes) run.note?.(redact(note));
            return value;
          });
        };
      const ownedEntry = () => {
        if (stale()) throw new Error(STALE_MESSAGE);
        if (shared.size && runtime.pageRegistry.findByOwner(owner).length > 1)
          throw new Error('Multiple browser pages are open. Give an explicit pageId from browser.pages().');
        const entry = currentPageId === undefined ? undefined : runtime.pageRegistry.get(currentPageId);
        if (!entry) throw new Error(NO_PAGE_MESSAGE);
        if (entry.ownerId !== undefined && entry.ownerId !== owner) throw new Error(FOREIGN_PAGE_MESSAGE);
        return entry;
      };
      const liveContext = (): object => {
        if (locked()) throw new Error(LOCKED_MESSAGE);
        const entry = ownedEntry();
        const context = entry.context ?? (livePage(runtime, entry) as { context(): object }).context();
        return liveGuard(context, entry.id);
      };
      // A typed secret locks raw page access only while a page this session typed it into can still be open.
      const releaseIfClosed = () => {
        const pages = runtime.pageRegistry.findByOwner(owner);
        for (const id of shared.keys()) if (!pages.some((page) => page.browserId === id)) shared.delete(id);
        if (!pages.length) profile?.released();
      };
      const call = async (method: BrowserMethod, options: unknown): Promise<unknown> => {
        await fence(method.toolName === LAUNCH_TOOL);
        const selection = profile?.selection?.();
        retired?.throwIfAborted();
        const signal = selection?.signal ? AbortSignal.any([run.signal, selection.signal]) : run.signal;
        if (locked() && LOCKED_TOOLS.includes(method.toolName)) throw new Error(LOCKED_MESSAGE);
        // A bare close ends every page this session owns, not only the latest launch's browser, so earlier
        // launches and pages a failed script left behind stop rendering. Other sessions' tabs stay open.
        if (
          method.toolName === CLOSE_TOOL &&
          (options as { browserId?: unknown } | undefined)?.browserId === undefined
        ) {
          const pagesRemoved = runtime.pageRegistry
            .findByOwner(owner)
            .filter((entry) => entry.ownerId === owner).length;
          const reviewed = await dispatch(
            await genericOperation(`browser.${method.name}`, [options ?? {}], currentPageId),
            async () => {
              if (retired?.aborted || selection?.current() === false) throw new Error(STALE_MESSAGE);
              await host.closeOwnedPages(run.sessionId);
              currentPageId = undefined;
              releaseIfClosed();
              return JSON.stringify({ pagesRemoved, message: `Closed ${pagesRemoved} page(s) this session owned.` });
            },
          );
          return redact([reviewed.value, ...reviewed.notes].join('\n'));
        }
        // A JSON copy leaves no script-realm object in what the tool validates.
        let input = JSON.parse(JSON.stringify(options ?? {})) as Record<string, unknown>;
        const resource = input.resource;
        if (
          resource !== undefined &&
          (method.toolName !== LAUNCH_TOOL || typeof resource !== 'string' || !resources().includes(resource))
        )
          throw new Error('Browser resource not authorized.');
        if (
          managedProfile(input.profileName) ||
          input.strictChromeForTesting !== undefined ||
          (typeof input.vmBrowserId === 'string' && managedProfile(input.vmBrowserId.replace(/^browser-/u, ''))) ||
          ((method.toolName === 'browser_create_profile' || method.toolName === 'browser_delete_profile') &&
            managedProfile(input.name))
        )
          throw new Error('Use an authorized browser resource.');
        if (method.toolName === SCREENSHOT_TOOL) input.maskPasswords = true;
        if (method.toolName === LAUNCH_TOOL) {
          if (input.pageId !== undefined || input.browserId !== undefined)
            throw new Error('Launch cannot target an existing page or browser.');
          // Refused before stripping, so a container never silently drops a vm option it cannot honour.
          if (host.contained) input = containedLaunchInput(input);
          if (resource === undefined) {
            for (const key of STRIPPED_LAUNCH_OPTIONS) delete input[key];
          }
          // Agents reuse profiles; a new one is created on purpose with createProfile, never by a launch.
          if (
            resource === undefined &&
            typeof input.profileName === 'string' &&
            !(await runtime.profileService.get(input.profileName))
          )
            throw new Error(unknownProfileMessage(input.profileName));
          if (profile) input = await profile.launchInput(input, signal);
        }
        if (method.toolName === DOWNLOAD_TOOL) {
          // Downloads land only in the session's artifacts: the folder is never the script's to choose.
          const dir = await downloadDirectory?.();
          if (dir === undefined) throw new Error(NO_DOWNLOAD_DIRECTORY_MESSAGE);
          input = { ...input, downloadDirectory: dir };
        } else if (method.toolName === LIST_NETWORK_TOOL) {
          // A capture's name is Po's to give, so a run can end the capture it armed and no later one.
          delete input.captureId;
          if (input.captureResponseBodies === true) input.captureId = crypto.randomUUID();
        } else if (method.toolName === REPLAY_TOOL) {
          // Only a capture this run armed, and always on the page it was armed on.
          const armedPage = typeof input.captureId === 'string' ? armedCaptures.get(input.captureId) : undefined;
          if (armedPage === undefined) throw new Error(REPLAY_NOT_ARMED_MESSAGE);
          input[PAGE_TARGET] = armedPage;
        } else if (captureDirectory && OMITTED_OPTIONS[method.toolName] !== undefined) {
          const dir = await captureDirectory();
          if (dir !== undefined) input = captureInput(paths, method.toolName, input, dir);
        }
        const properties = method.schema.properties ?? {};
        if (
          PAGE_TARGET in properties &&
          input[PAGE_TARGET] === undefined &&
          method.schema.required?.includes(PAGE_TARGET)
        )
          input[PAGE_TARGET] = ownedEntry().id;
        if (
          BROWSER_TARGET in properties &&
          input[BROWSER_TARGET] === undefined &&
          (currentPageId !== undefined || method.schema.required?.includes(BROWSER_TARGET))
        )
          input[BROWSER_TARGET] = ownedEntry().browserId;
        const target = typeof input.pageId === 'string' ? runtime.pageRegistry.get(input.pageId) : undefined;
        if (input.pageId !== undefined && (!target || target.ownerId !== owner)) throw new Error(FOREIGN_PAGE_MESSAGE);
        if (
          method.toolName !== CLOSE_TOOL &&
          typeof input.browserId === 'string' &&
          (!runtime.pageRegistry.findByOwner(owner).some((page) => page.browserId === input.browserId) ||
            shared.has(input.browserId) ||
            managedProfile(runtime.browserService?.getBrowser(input.browserId)?.profileName))
        )
          throw new Error('Browser-wide operations require a private browser owned by this session.');
        const route = target
          ? shared.get(target.browserId)
          : method.toolName === CLOSE_TOOL && typeof input.browserId === 'string'
            ? shared.get(input.browserId)
            : resource;
        if (target && !route && managedProfile(runtime.browserService?.getBrowser(target.browserId)?.profileName))
          throw new Error(STALE_MESSAGE);
        if (route !== undefined) {
          if (
            ['browser_start_trace', 'browser_stop_trace', 'browser_start_recording', 'browser_stop_recording'].includes(
              method.toolName,
            )
          )
            throw new Error('Recording is unavailable on shared browsers.');
          const value = method.toolName === TYPE_TOOL ? input.text : input.value;
          if (
            (method.toolName === TYPE_TOOL || method.toolName === FILL_TOOL) &&
            typeof value === 'string' &&
            hasInputTemplate(value)
          )
            throw new Error('Input templates are unavailable on shared browsers.');
        }
        const closingPage =
          method.toolName === CLOSE_TOOL && typeof input.browserId === 'string'
            ? runtime.pageRegistry.findByOwner(owner).find((page) => page.browserId === input.browserId)
            : undefined;
        const assertCurrent = (before = true) => {
          if (before && closingPage && runtime.pageRegistry.get(closingPage.id) !== closingPage)
            throw new Error(STALE_MESSAGE);
          if (selection?.current() === false || stale() || (typeof route === 'string' && !resources().includes(route)))
            throw new Error(STALE_MESSAGE);
        };
        assertCurrent();
        const capturePage =
          method.toolName === LIST_NETWORK_TOOL && typeof input[PAGE_TARGET] === 'string'
            ? input[PAGE_TARGET]
            : undefined;
        if (method.toolName === LIST_NETWORK_TOOL && input.captureResponseBodies === false) {
          // A stop is always named, and only with a capture this run armed on that page, the newest first. An unnamed
          // stop would end whatever capture the page holds now, which another run may have armed since.
          const owned = [...armedCaptures].filter(([, page]) => page === capturePage).at(-1)?.[0];
          if (owned === undefined) throw new Error(STOP_NOT_ARMED_MESSAGE);
          input.captureId = owned;
        }
        let output: Awaited<ReturnType<BrowseHost['call']>>;
        let notes: readonly string[] = [];
        try {
          const policy = route === undefined ? profile?.policy(run.signal, run.operationSignal) : undefined;
          const perform = () => {
            assertCurrent();
            if (target && (runtime.pageRegistry.get(target.id) !== target || target.ownerId !== owner))
              throw new Error(STALE_MESSAGE);
            // Record only an admitted call, before arming, so cancelled calls still stop exactly their own capture.
            if (capturePage !== undefined && typeof input.captureId === 'string')
              armedCaptures.set(input.captureId, capturePage);
            const callSignal = selection?.signal ? AbortSignal.any([signal, selection.signal]) : signal;
            return selection?.environmentId !== undefined
              ? host.call(
                  owner,
                  method.toolName,
                  input,
                  callSignal,
                  policy,
                  isUnattended(run) || undefined,
                  selection.environmentId,
                )
              : host.call(owner, method.toolName, input, callSignal, policy, isUnattended(run) || undefined);
          };
          const typing = method.toolName === TYPE_TOOL;
          // Pass the original value to hooks, including any unresolved secret reference.
          const value = typing ? input.text : input.value;
          // A value that is not text is the tool's own schema error to report.
          if ((method.toolName === FILL_TOOL || typing) && typeof value === 'string') {
            const reviewed = await reviewedInput(
              { action: typing ? 'type' : 'fill', value, inspect: () => inspectField(input, typing) },
              input[PAGE_TARGET],
              perform,
            );
            output = reviewed.value;
            notes = reviewed.notes;
          } else if (run.operation) {
            const pageId = input[PAGE_TARGET];
            const element = input.element;
            const inspect =
              method.name === 'pressKey' && typeof pageId === 'string'
                ? runtime.pageRegistry.get(pageId)?.page
                  ? element && typeof element === 'object'
                    ? () => inspectField({ ...element, pageId }, false)
                    : () => inspectFocused(pageId)
                  : undefined
                : ELEMENT_TARGET_FIELDS.some((key) => input[key] !== undefined) && PAGE_TARGET in properties
                  ? () => inspectField(input, false)
                  : undefined;
            const reviewed = await dispatch(
              await genericOperation(
                `browser.${method.name}`,
                method.toolName === FILL_TOOL || typing ? ['[private or unreadable input]'] : [options ?? {}],
                input[PAGE_TARGET],
                inspect,
              ),
              perform,
            );
            output = reviewed.value;
            notes = reviewed.notes;
          } else output = await perform();
        } catch (error) {
          if (error instanceof Error) {
            error.message = redact(error.message);
            throw error;
          }
          throw new Error(redact(String(error)));
        }
        if (method.toolName === LAUNCH_TOOL) {
          retired?.throwIfAborted();
          if (selection?.current() === false || (typeof resource === 'string' && !resources().includes(resource))) {
            await host.closeOwnedPages(run.sessionId);
            throw new Error(STALE_MESSAGE);
          }
          if (typeof resource === 'string') {
            const id = parsedPageId(output.text);
            const page = id && runtime.pageRegistry.get(id);
            if (!page || page.ownerId !== owner) throw new Error(FOREIGN_PAGE_MESSAGE);
            shared.set(page.browserId, resource);
          }
          profile?.opened();
        }
        assertCurrent(false);
        if (method.toolName === CLOSE_TOOL || method.toolName === CLOSE_PAGE_TOOL) releaseIfClosed();
        let result = output.text;
        if (method.toolName === 'browser_list_profiles' && result.startsWith('{')) {
          const list = JSON.parse(result) as { profiles: { name: string }[] };
          const profiles = list.profiles.filter(({ name }) => !managedProfile(name));
          result = JSON.stringify({ profiles, profileCount: profiles.length });
        }
        const text = redact([result, ...notes].join('\n'));
        if (capturePage !== undefined) settleCaptures(capturePage, input, text);
        const pageId = method.toolName === INSPECT_TOOL ? undefined : parsedPageId(text);
        if (pageId !== undefined && runtime.pageRegistry.get(pageId)?.ownerId === owner) currentPageId = pageId;
        else if (currentPageId !== undefined && !runtime.pageRegistry.get(currentPageId)) currentPageId = undefined;
        return output.images.length > 0 ? { text, images: output.images } : text;
      };
      const members: Record<string, unknown> = {
        get page() {
          const entry = ownedEntry();
          return liveGuard(
            livePage(runtime, entry) as object,
            entry.id,
            {
              context: () => {
                if (locked()) throw new Error(LOCKED_MESSAGE);
                return liveGuard(
                  entry.context ?? (livePage(runtime, entry) as { context(): object }).context(),
                  entry.id,
                );
              },
            },
            true,
          );
        },
        get context() {
          return liveContext();
        },
        resources: () => (retired?.aborted ? [] : resources()),
        pages: (): BrowserPageSummary[] =>
          stale() || host.isOwnerClosing?.(owner)
            ? []
            : runtime.pageRegistry.findByOwner(owner).map((entry) => ({
                pageId: entry.id,
                browserId: entry.browserId,
                ...(shared.has(entry.browserId) ? { resource: shared.get(entry.browserId) } : {}),
                url: redact(entry.url),
                title: redact(entry.title),
                current: entry.id === currentPageId,
              })),
        closeOwnedPages: async () => {
          const selection = profile?.selection?.();
          const reviewed = await dispatch(
            await genericOperation('browser.closeOwnedPages', [], currentPageId),
            async () => {
              if (retired?.aborted || selection?.current() === false) throw new Error(STALE_MESSAGE);
              await host.closeOwnedPages(run.sessionId);
              releaseIfClosed();
            },
          );
          for (const note of reviewed.notes) run.note?.(redact(note));
        },
      };
      for (const method of methods) members[method.name] = (options?: unknown) => call(method, options);
      return members;
    },
  };
}

function unknownProfileMessage(name: string): string {
  return `No browser profile named "${name}". Reuse one from browser.listProfiles(), leave profileName out when no saved sign-in is needed, or call browser.createProfile({ name }) only when the person wants a new lasting sign-in.`;
}
