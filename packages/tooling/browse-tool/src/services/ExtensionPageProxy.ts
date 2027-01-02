/**
 * ExtensionPageProxy
 *
 * DESIGN PATTERNS:
 * - Proxy pattern for Playwright API compatibility
 * - Service pattern for business logic encapsulation
 * - Adapter pattern to bridge extension and Playwright interfaces
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Match Playwright Page interface methods
 * - Route calls through ExtensionTaskQueue
 *
 * AVOID:
 * - Blocking operations
 * - Missing error handling
 * - Incomplete Playwright API coverage
 */

import { type Path, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { DEFAULT_TOOL_TIMEOUT_MS } from '../constants/timeouts.js';
import type { ToolFileSystem } from '../types/index.js';
import { PAGE_PROXY_BRAND } from '../utils/extension-expect.js';
import { browseLog } from '../utils/logger.js';
import type { ExtensionTaskQueue } from './ExtensionTaskQueue.js';
import { LocatorProxy } from './LocatorProxy.js';
import { redactInputValues } from './SensitiveInputPolicy.js';

export type ExtensionPageFs = Pick<ToolFileSystem, 'mkdir' | 'writeFile'>;

/**
 * Locator options for element selection
 */
export interface LocatorOptions {
  /** CSS selector, XPath, or text content */
  selector: string;
  /** Selector strategy */
  strategy?: 'css' | 'xpath' | 'text' | 'role' | 'uid';
}

/**
 * Click options
 */
export interface ClickOptions {
  /** Number of clicks */
  clickCount?: number;
  /** Delay between mousedown and mouseup */
  delay?: number;
  /** Mouse button */
  button?: 'left' | 'right' | 'middle';
  /** Modifier keys */
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  /** Offset from the element's top-left corner */
  position?: { x: number; y: number };
}

/**
 * Fill options
 */
export interface FillOptions {
  /** Whether to clear existing content first */
  force?: boolean;
}

/**
 * Screenshot options
 */
export interface ScreenshotOptions {
  /** Screenshot path */
  path?: string;
  /** Full page screenshot */
  fullPage?: boolean;
  /** Image format */
  type?: 'png' | 'jpeg';
}

/**
 * Goto options
 */
export interface GotoOptions {
  /** Wait until event */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
  /** Timeout in milliseconds */
  timeout?: number;
}

/**
 * Wait for selector options
 */
export interface WaitForSelectorOptions {
  /** Wait for state */
  state?: 'attached' | 'detached' | 'visible' | 'hidden';
  /** Timeout in milliseconds */
  timeout?: number;
}

/**
 * Proxy response from extension
 */
interface ProxyResponse {
  success: boolean;
  result?: unknown;
  error?: string;
}

export interface IExtensionElementHandleProxy {
  asElement(): IExtensionElementHandleProxy | null;
  evaluate<T>(fn: string | ((element: Element, ...args: unknown[]) => T), ...args: unknown[]): Promise<T>;
  setInputFiles(files: string | string[]): Promise<void>;
  dispose(): Promise<void>;
}

const ELEMENT_HANDLE_MARKER_ATTR = 'data-browse-tool-handle-id';

function summarizeArgs(args: Record<string, unknown>): string {
  return JSON.stringify(redactInputValues(args), (_key, value) => {
    if (typeof value === 'string' && value.length > 240) {
      return `${value.slice(0, 240)}...<trimmed>`;
    }
    return value;
  });
}

function debugProxy(enabled: boolean, message: string, details?: Record<string, unknown>): void {
  if (!enabled) {
    return;
  }

  if (details) {
    browseLog.error(`[ExtensionPageProxy] ${message}`, details);
    return;
  }

  browseLog.error(`[ExtensionPageProxy] ${message}`);
}

function resolveProxyValue<T>(result: unknown): T | undefined {
  if (typeof result === 'object' && result !== null && 'value' in result) {
    return (result as { value?: T }).value;
  }
  return result as T;
}

export interface IExtensionPageProxy {
  /** Set the target page for this proxy */
  setTarget(pageId: string, browserId: string): void;
  /** Get the current page ID */
  readonly pageId: string | undefined;
  /** Get the current browser ID */
  readonly browserId: string | undefined;
  goto(url: string, options?: GotoOptions): Promise<void>;
  click(selector: string, options?: ClickOptions): Promise<void>;
  fill(selector: string, value: string, options?: FillOptions): Promise<void>;
  type(selector: string, text: string, options?: { delay?: number }): Promise<void>;
  press(key: string): Promise<void>;
  hover(selector: string): Promise<void>;
  selectOption(selector: string, values: string | string[]): Promise<void>;
  waitForSelector(selector: string, options?: WaitForSelectorOptions): Promise<void>;
  waitForTimeout(timeout: number): Promise<void>;
  screenshot(options?: ScreenshotOptions): Promise<string>;
  content(): Promise<string>;
  title(): Promise<string>;
  textContent(selector: string): Promise<string | null>;
  innerText(selector: string): Promise<string>;
  inputValue(selector: string): Promise<string>;
  url(): string;
  evaluate<T>(fn: string | ((...args: unknown[]) => T), ...args: unknown[]): Promise<T>;
  evaluateHandle<T>(
    fn: string | ((...args: unknown[]) => T),
    ...args: unknown[]
  ): Promise<IExtensionElementHandleProxy>;
  getSnapshot(): Promise<string>;
  /** Locator factory: find elements by ARIA role */
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): LocatorProxy;
  /** Locator factory: find elements by text content */
  getByText(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy;
  /** Locator factory: find elements by associated label */
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy;
  /** Locator factory: find elements by placeholder attribute */
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy;
  /** Locator factory: find elements by data-testid */
  getByTestId(testId: string): LocatorProxy;
  /** Locator factory: find elements by CSS selector */
  locator(selector: string): LocatorProxy;
  /** Returns a minimal browser context stub */
  context(): { clearCookies: () => Promise<void>; newCDPSession: () => Promise<never> };
  /** Reload the page */
  reload(options?: { waitUntil?: string; timeout?: number }): Promise<void>;
  /** Get current URL asynchronously from the page */
  currentUrlAsync(): Promise<string>;
  /** Stub for waitForResponse — falls back to waitForTimeout */
  waitForResponse(urlOrPredicate: unknown, options?: { timeout?: number }): Promise<void>;
  /** Get cookies and storage state for the current target page */
  getStorageState(): Promise<Record<string, unknown>>;
  /** Clear cookies and storage state for the current target page */
  clearStorageState(): Promise<void>;
  /** Start recording tab video via chrome.tabCapture */
  startRecording(): Promise<void>;
  /** Stop recording and return base64-encoded WebM video data */
  stopRecording(): Promise<string>;
}

export class ExtensionPageProxy implements IExtensionPageProxy {
  readonly [PAGE_PROXY_BRAND] = true;

  private currentUrl = '';
  private urlRevision = 0;
  private readonly defaultTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS;
  private _pageId?: string;
  private _browserId?: string;

  constructor(
    private readonly taskQueue: ExtensionTaskQueue,
    private readonly paths: Pick<Path.Path, 'dirname'>,
    private readonly fs: ExtensionPageFs,
    private readonly debugEnabled = false,
  ) {}

  /**
   * Set the target page for this proxy.
   * Must be called before using the proxy.
   */
  setTarget(pageId: string, browserId: string, cachedUrl = ''): void {
    this._pageId = pageId;
    this._browserId = browserId;
    this.currentUrl = cachedUrl;
    void this.currentUrlAsync().catch(() => {
      debugProxy(this.debugEnabled, 'Target URL refresh failed; retaining cached URL', { browserId, pageId });
    });
  }

  /**
   * Get the current page ID
   */
  get pageId(): string | undefined {
    return this._pageId;
  }

  /**
   * Get the current browser ID
   */
  get browserId(): string | undefined {
    return this._browserId;
  }

  /**
   * Navigate to URL
   */
  async goto(url: string, options?: GotoOptions): Promise<void> {
    const revision = ++this.urlRevision;
    const result = await this.executeTask('browser_navigate', {
      url,
      waitUntil: options?.waitUntil,
      timeout: options?.timeout,
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Navigation failed');
    }

    if (revision === this.urlRevision) this.currentUrl = url;
  }

  /**
   * Click an element
   */
  async click(selector: string, options?: ClickOptions): Promise<void> {
    const result = await this.executeTask('browser_click', {
      selector,
      clickCount: options?.clickCount,
      delay: options?.delay,
      button: options?.button,
      modifiers: options?.modifiers,
      position: options?.position,
    });

    if (!result.success) {
      throw new Error(result.error ?? `Click failed on ${selector}`);
    }
  }

  /**
   * Fill an input field
   */
  async fill(selector: string, value: string, options?: FillOptions): Promise<void> {
    const result = await this.executeTask('browser_fill', {
      selector,
      value,
      force: options?.force,
    });

    if (!result.success) {
      throw new Error(result.error ?? `Fill failed on ${selector}`);
    }
  }

  /**
   * Type text character by character
   */
  async type(selector: string, text: string, options?: { delay?: number }): Promise<void> {
    const result = await this.executeTask('browser_type', {
      selector,
      text,
      delay: options?.delay,
    });

    if (!result.success) {
      throw new Error(result.error ?? `Type failed on ${selector}`);
    }
  }

  /**
   * Press a key
   */
  async press(key: string): Promise<void> {
    const result = await this.executeTask('browser_press_key', {
      key,
    });

    if (!result.success) {
      throw new Error(result.error ?? `Press key failed: ${key}`);
    }
  }

  /**
   * Hover over an element
   */
  async hover(selector: string): Promise<void> {
    const result = await this.executeTask('browser_hover', {
      selector,
    });

    if (!result.success) {
      throw new Error(result.error ?? `Hover failed on ${selector}`);
    }
  }

  /**
   * Select options from a dropdown
   */
  async selectOption(selector: string, values: string | string[]): Promise<void> {
    const result = await this.executeTask('browser_select', {
      selector,
      values: Array.isArray(values) ? values : [values],
    });

    if (!result.success) {
      throw new Error(result.error ?? `Select option failed on ${selector}`);
    }
  }

  /**
   * Wait for a selector to match
   */
  async waitForSelector(selector: string, options?: WaitForSelectorOptions): Promise<void> {
    const result = await this.executeTask('browser_wait_for', {
      selector,
      state: options?.state ?? 'visible',
      timeout: options?.timeout,
    });

    if (!result.success) {
      throw new Error(result.error ?? `Wait for selector failed: ${selector}`);
    }
  }

  /**
   * Wait for a timeout
   */
  async waitForTimeout(timeout: number): Promise<void> {
    const result = await this.executeTask('browser_wait_for', {
      timeout,
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Wait for timeout failed');
    }
  }

  /**
   * Take a screenshot
   */
  async screenshot(options?: ScreenshotOptions): Promise<string> {
    const result = await this.executeTask('browser_screenshot', {
      path: options?.path,
      fullPage: options?.fullPage,
      type: options?.type,
      format: options?.type,
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Screenshot failed');
    }

    const screenshotResult = result.result as
      | { content?: Array<{ type?: string; data?: string; mimeType?: string }> }
      | undefined;
    const firstContent = screenshotResult?.content?.[0];
    if (options?.path && firstContent?.type === 'image' && typeof firstContent.data === 'string') {
      await this.fs.mkdir(this.paths.dirname(options.path), { recursive: true });
      await this.fs.writeFile(options.path, Result.getOrThrow(Base64.decodeLenient(firstContent.data)));
      return options.path;
    }

    return (result.result as { path?: string })?.path ?? '';
  }

  /**
   * Get page HTML content
   */
  async content(): Promise<string> {
    const result = await this.executeTask('browser_evaluate_script', {
      script: 'document.documentElement.outerHTML',
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Get content failed');
    }

    return resolveProxyValue<string>(result.result) ?? '';
  }

  /**
   * Get page title
   */
  async title(): Promise<string> {
    const result = await this.executeTask('browser_evaluate_script', {
      script: 'document.title',
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Get title failed');
    }

    return resolveProxyValue<string>(result.result) ?? '';
  }

  /**
   * Get text content for the first element matching a selector.
   */
  async textContent(selector: string): Promise<string | null> {
    return this.locator(selector).textContent();
  }

  /**
   * Get inner text for the first element matching a selector.
   */
  async innerText(selector: string): Promise<string> {
    return this.locator(selector).innerText();
  }

  /**
   * Get input value for the first element matching a selector.
   */
  async inputValue(selector: string): Promise<string> {
    return this.locator(selector).inputValue();
  }

  /**
   * Get current URL (synchronous)
   * Returns the latest cached value. Call currentUrlAsync() to refresh it.
   */
  url(): string {
    return this.currentUrl;
  }

  /**
   * Evaluate JavaScript in page context
   */
  async evaluate<T>(fn: string | ((...args: unknown[]) => T), ...args: unknown[]): Promise<T> {
    const script =
      typeof fn === 'function' ? `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})` : fn;

    const result = await this.executeTask('browser_evaluate_script', {
      script,
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Evaluate failed');
    }

    return resolveProxyValue<T>(result.result) as T;
  }

  /**
   * Evaluate a page function and return a small element-handle proxy.
   * Extension mode cannot keep real Playwright JSHandles across the server boundary,
   * so DOM element results are marked in-page and later resolved by that marker.
   */
  async evaluateHandle<T>(
    fn: string | ((...args: unknown[]) => T),
    ...args: unknown[]
  ): Promise<IExtensionElementHandleProxy> {
    const markerValue = `handle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const functionSource = typeof fn === 'function' ? fn.toString() : fn;
    const argsJson = JSON.stringify(args);
    const markerAttrJson = JSON.stringify(ELEMENT_HANDLE_MARKER_ATTR);
    const markerValueJson = JSON.stringify(markerValue);

    const result = await this.evaluate<{ element: boolean }>(`async () => {
      const pageFunctionOrValue = (${functionSource});
      const args = ${argsJson};
      const value = typeof pageFunctionOrValue === 'function'
        ? await pageFunctionOrValue(...args)
        : pageFunctionOrValue;
      if (!(value instanceof Element)) {
        return { element: false };
      }
      value.setAttribute(${markerAttrJson}, ${markerValueJson});
      return { element: true };
    }`);

    return new ExtensionElementHandleProxy(this, ELEMENT_HANDLE_MARKER_ATTR, markerValue, Boolean(result?.element));
  }

  /**
   * Get accessibility snapshot
   */
  async getSnapshot(): Promise<string> {
    const result = await this.executeTask('browser_snapshot', {});

    if (!result.success) {
      throw new Error(result.error ?? 'Get snapshot failed');
    }

    const snapshot = resolveProxyValue<unknown>(result.result);
    if (typeof snapshot === 'string') {
      return snapshot;
    }
    if (snapshot === undefined || snapshot === null) {
      return '';
    }
    return JSON.stringify(snapshot, null, 2);
  }

  // ── Locator factory methods ─────────────────────────────────────

  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this, [{ type: 'role', role, options }]);
  }

  getByText(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this, [{ type: 'text', text, options }]);
  }

  getByLabel(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this, [{ type: 'label', text, options }]);
  }

  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this, [{ type: 'placeholder', text, options }]);
  }

  getByTestId(testId: string): LocatorProxy {
    return new LocatorProxy(this, [{ type: 'testId', testId }]);
  }

  locator(selector: string): LocatorProxy {
    return new LocatorProxy(this, [{ type: 'css', selector }]);
  }

  // ── Additional Playwright Page API methods ──────────────────────

  /**
   * Returns a minimal browser context stub with clearCookies support.
   */
  context(): { clearCookies: () => Promise<void>; newCDPSession: () => Promise<never> } {
    return {
      clearCookies: async () => {
        await this.clearStorageState();
      },
      newCDPSession: async () => {
        throw new Error(
          'context.newCDPSession is unavailable in Chrome extension mode. Use the built-in browser network, console, evaluate, and emulation tools instead.',
        );
      },
    };
  }

  /**
   * Reload the current page.
   */
  async reload(options?: { waitUntil?: string; timeout?: number }): Promise<void> {
    const result = await this.executeTask('browser_reload', {
      waitUntil: options?.waitUntil,
      timeout: options?.timeout,
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Reload failed');
    }
  }

  /**
   * Get current URL asynchronously by evaluating window.location.href
   * in the page context. More accurate than url() after client-side navigation.
   */
  async currentUrlAsync(): Promise<string> {
    // A delayed read must not replace a newer target or navigation.
    const revision = ++this.urlRevision;
    const href = await this.evaluate<string>('window.location.href');
    if (revision === this.urlRevision && typeof href === 'string' && href) {
      this.currentUrl = href;
    }
    return this.currentUrl;
  }

  /**
   * Wait for a network response using the extension's DevTools-backed network listener.
   */
  async waitForResponse(urlOrPredicate: unknown, options?: { timeout?: number }): Promise<void> {
    const responseTarget =
      typeof urlOrPredicate === 'string'
        ? { url: urlOrPredicate }
        : urlOrPredicate instanceof RegExp
          ? { urlPattern: { source: urlOrPredicate.source, flags: urlOrPredicate.flags } }
          : null;

    if (!responseTarget) {
      throw new Error('Extension mode only supports waitForResponse with a string or RegExp target');
    }

    const result = await this.executeTask('browser_wait_for_response', {
      ...responseTarget,
      timeout: options?.timeout ?? this.defaultTimeoutMs,
    });

    if (!result.success) {
      throw new Error(result.error ?? 'Wait for response failed');
    }
  }

  /**
   * Read cookies and storage state for the current target page.
   */
  async getStorageState(): Promise<Record<string, unknown>> {
    const result = await this.executeTask('browser_get_storage_state', {});

    if (!result.success) {
      throw new Error(result.error ?? 'Get storage state failed');
    }

    return (result.result as Record<string, unknown>) ?? {};
  }

  /**
   * Clear cookies and storage state for the current target page.
   */
  async clearStorageState(): Promise<void> {
    const result = await this.executeTask('browser_clear_storage_state', {});

    if (!result.success) {
      throw new Error(result.error ?? 'Clear storage state failed');
    }
  }

  /**
   * Start recording tab video via chrome.tabCapture in the extension.
   */
  async startRecording(): Promise<void> {
    const result = await this.executeTask('browser_start_recording', {});

    if (!result.success) {
      throw new Error(result.error ?? 'Start recording failed');
    }
  }

  /**
   * Stop recording and return base64-encoded WebM video data.
   */
  async stopRecording(): Promise<string> {
    const result = await this.executeTask('browser_stop_recording', {});

    if (!result.success) {
      throw new Error(result.error ?? 'Stop recording failed');
    }

    return (result.result as { videoBase64?: string })?.videoBase64 ?? '';
  }

  async setInputFilesBySelector(selector: string, files: string | string[]): Promise<void> {
    const result = await this.executeTask('browser_upload_file', {
      selector,
      files,
    });

    if (!result.success) {
      throw new Error(result.error ?? `Set input files failed on ${selector}`);
    }
  }

  /**
   * Execute a task through the extension task queue
   */
  private async executeTask(tool: string, args: Record<string, unknown>): Promise<ProxyResponse> {
    if (!this._pageId || !this._browserId) {
      return {
        success: false,
        error: 'Extension page proxy target is not initialized',
      };
    }

    const argsWithTarget = {
      ...args,
      pageId: this._pageId,
    };

    debugProxy(this.debugEnabled, 'Queueing extension task', {
      tool,
      browserId: this._browserId,
      pageId: this._pageId,
      args: summarizeArgs(argsWithTarget),
    });

    let taskResult;
    try {
      taskResult = await this.taskQueue.queueTask(tool, argsWithTarget, this.defaultTimeoutMs, this._browserId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugProxy(this.debugEnabled, 'Extension task threw before result', {
        tool,
        browserId: this._browserId,
        pageId: this._pageId,
        error: message,
      });
      return {
        success: false,
        error: `Extension task "${tool}" threw for page "${this._pageId}" in browser "${this._browserId}": ${message}`,
      };
    }

    if (!taskResult.success) {
      debugProxy(this.debugEnabled, 'Extension task returned unsuccessful result', {
        tool,
        browserId: this._browserId,
        pageId: this._pageId,
        taskError: taskResult.error ?? 'Task failed',
        taskResult,
      });
      return {
        success: false,
        error:
          taskResult.error ??
          `Extension task "${tool}" failed for page "${this._pageId}" in browser "${this._browserId}"`,
      };
    }

    const content = taskResult.result?.content?.[0];
    if (content?.type === 'text' && content.text) {
      try {
        const parsed = JSON.parse(content.text);
        debugProxy(this.debugEnabled, 'Extension task completed with JSON text result', {
          tool,
          browserId: this._browserId,
          pageId: this._pageId,
        });
        return {
          success: true,
          result: parsed,
        };
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        debugProxy(this.debugEnabled, 'Extension result is plain text, not JSON', {
          tool,
          browserId: this._browserId,
          pageId: this._pageId,
          textLength: content.text.length,
        });
        return {
          success: true,
          result: { value: content.text },
        };
      }
    }

    debugProxy(this.debugEnabled, 'Extension task completed with non-text result payload', {
      tool,
      browserId: this._browserId,
      pageId: this._pageId,
      taskResult,
    });
    return {
      success: true,
      result: taskResult.result,
    };
  }
}

class ExtensionElementHandleProxy implements IExtensionElementHandleProxy {
  constructor(
    private readonly page: ExtensionPageProxy,
    private readonly markerAttr: string,
    private readonly markerValue: string,
    private readonly isElement: boolean,
  ) {}

  asElement(): IExtensionElementHandleProxy | null {
    return this.isElement ? this : null;
  }

  async evaluate<T>(fn: string | ((element: Element, ...args: unknown[]) => T), ...args: unknown[]): Promise<T> {
    this.assertElement();

    const functionSource = typeof fn === 'function' ? fn.toString() : fn;
    const argsJson = JSON.stringify(args);

    return this.page.evaluate<T>(`async () => {
      ${this.buildElementLookupScript()}
      const element = findMarkedElement();
      if (!element) {
        throw new Error('Extension element handle is no longer attached');
      }
      const pageFunction = (${functionSource});
      const args = ${argsJson};
      return await pageFunction(element, ...args);
    }`);
  }

  async setInputFiles(files: string | string[]): Promise<void> {
    this.assertElement();
    await this.page.setInputFilesBySelector(`[${this.markerAttr}="${this.markerValue}"]`, files);
  }

  async dispose(): Promise<void> {
    if (!this.isElement) {
      return;
    }

    await this.page.evaluate<void>(`() => {
      ${this.buildElementLookupScript()}
      findMarkedElement()?.removeAttribute(${JSON.stringify(this.markerAttr)});
    }`);
  }

  private assertElement(): void {
    if (!this.isElement) {
      throw new Error('Extension handle does not reference a DOM element');
    }
  }

  private buildElementLookupScript(): string {
    return `
      const collectRoots = (root, roots = []) => {
        roots.push(root);
        root.querySelectorAll('*').forEach((element) => {
          if (element.shadowRoot) collectRoots(element.shadowRoot, roots);
        });
        return roots;
      };
      const findMarkedElement = () => {
        const selector = ${JSON.stringify(`[${this.markerAttr}="${this.markerValue}"]`)};
        for (const root of collectRoots(document)) {
          const element = root.querySelector(selector);
          if (element) return element;
        }
        return null;
      };
    `;
  }
}
