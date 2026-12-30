/**
 * BaseTool - Abstract base class for MCP browser automation tools
 *
 * DESIGN PATTERNS:
 * - Template Method pattern for consistent tool interface
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Browser-based page resolution with pageId override
 * - Mode-aware execution (playwright vs extension)
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Return CallToolResult with content array
 * - Handle errors gracefully with isError flag
 * - Tools use browserId + optional pageId for page targeting
 *
 * AVOID:
 * - Global "active page" concept
 * - Business logic in base class (delegate to services)
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ElementHandle, Frame, Locator, Page } from 'playwright';
import type { z } from 'zod';

import { SensitiveInputError } from '../dataTypes/SensitiveInputError.js';
import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry, PageEntry } from '../services/PageRegistry.js';
import {
  getRuntimeSuppressionId,
  inputPinned,
  isTracing,
  parseInputTemplate,
  readSensitiveInputPolicy,
  resolveInputTemplate,
  sensitiveInputMessage,
  sensitiveOrigin,
  suppressCapture,
} from '../services/SensitiveInputPolicy.js';
import type { ToolExecutionContext, ToolExecutionOptions, ToolExecutor } from '../services/ToolExecutor.js';
import type { Tool, ToolDefinition } from '../types/index.js';
import { assertPageOwnership } from '../utils/ownerContext.js';

const SENSITIVE_INPUT_DONE = 'Sensitive input completed';

/** Tracks opaque DOM markers for elements targeted by sensitive input on a Playwright page. */
export interface SensitivePageMaskState {
  /** Random opaque attribute name assigned to targeted elements on this page generation. */
  readonly markerAttr: string;
  /** True if any sensitive target could not be safely marked (screenshots must fail closed). */
  unsafe: boolean;
  /** True if any targeted element is not covered by the conservative input/textarea/contenteditable mask. */
  hasNonFormTarget: boolean;
  /** Number of targeted elements successfully marked on this page generation. */
  markedCount: number;
}

const sensitivePageMasks = new WeakMap<Page, SensitivePageMaskState>();

/** Returns the active sensitive-input mask state for a Playwright page, if any. */
export function getSensitivePageMaskState(page: Page): SensitivePageMaskState | undefined {
  return sensitivePageMasks.get(page);
}

function ensureSensitivePageMaskState(page: Page): SensitivePageMaskState {
  const existing = sensitivePageMasks.get(page);
  if (existing) return existing;
  const state: SensitivePageMaskState = {
    markerAttr: `data-po-mask-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`,
    unsafe: false,
    hasNonFormTarget: false,
    markedCount: 0,
  };
  sensitivePageMasks.set(page, state);
  if (typeof page.on === 'function' && typeof page.once === 'function') {
    const cleanup = () => {
      if (sensitivePageMasks.get(page) === state) {
        sensitivePageMasks.delete(page);
      }
      page.off('framenavigated', release);
      page.off('close', onClose);
    };
    const release = (frame: Frame) => {
      if (frame !== page.mainFrame()) return;
      cleanup();
    };
    const onClose = () => {
      cleanup();
    };
    page.on('framenavigated', release);
    page.once('close', onClose);
  }
  return state;
}

async function markSensitiveTarget(state: SensitivePageMaskState, handle: ElementHandle): Promise<void> {
  if (typeof handle.evaluate !== 'function') {
    state.unsafe = true;
    return;
  }
  try {
    const result = await handle.evaluate((el, attr) => {
      let target: Node | null = el;
      let crossedClosedShadow = false;
      while (target) {
        const root = target.getRootNode();
        if (root instanceof ShadowRoot && root.mode === 'closed') {
          target = root.host;
          crossedClosedShadow = true;
          continue;
        }
        break;
      }
      if (!(target instanceof Element)) return { marked: false, nonForm: true };
      target.setAttribute(attr, '1');
      const tag = target.tagName.toLowerCase();
      const isFormControl =
        !crossedClosedShadow &&
        (tag === 'input' ||
          tag === 'textarea' ||
          (target.hasAttribute('contenteditable') &&
            target.getAttribute('contenteditable')?.toLowerCase() !== 'false'));
      return {
        marked: target.getAttribute(attr) === '1',
        nonForm: !isFormControl,
      };
    }, state.markerAttr);
    if (result && typeof result === 'object' ? result.marked : result === true) {
      state.markedCount += 1;
      if (result && typeof result === 'object' && result.nonForm) {
        state.hasNonFormTarget = true;
      }
    } else {
      state.unsafe = true;
    }
  } catch {
    // Fail closed: screenshots on this page will be withheld because target masking could not be guaranteed.
    state.unsafe = true;
  }
}
/** How one sensitive fill or type reaches the page in each mode. */
export interface SensitiveInputRequest {
  toolName: string;
  pageId: string;
  /** Tool arguments without the template; the resolved value is added under `valueKey` for the extension. */
  args: Record<string, unknown>;
  valueKey: 'value' | 'text';
  template: string;
  timeout: number;
  locate(page: Page): Promise<Locator>;
  input(handle: ElementHandle, value: string): Promise<void>;
}

/**
 * Common input properties for page targeting.
 * All tools that operate on pages should extend this interface.
 */
export interface PageTargetInput {
  /** Page ID to operate on (browserId can be derived from this) */
  pageId: string;
}

/**
 * Abstract base class for all MCP browser automation tools.
 * Provides browser-based page resolution and response helpers.
 */
export abstract class BaseTool<TInput = unknown> implements Tool<TInput> {
  constructor(
    protected readonly pageRegistry: IPageRegistry,
    protected readonly browserService: IBrowserService,
    protected readonly toolExecutor: ToolExecutor,
  ) {}

  /**
   * Returns the tool definition including name, description, and input schema.
   * Must be implemented by subclasses.
   */
  abstract getDefinition(): ToolDefinition;

  /**
   * Returns the Zod schema for this tool's input.
   * Used for schema-guided coercion and validation.
   */
  abstract getInputSchema(): z.ZodObject<z.ZodRawShape>;

  /**
   * Executes the tool with the provided input.
   * Must be implemented by subclasses.
   */
  abstract execute(input: TInput): Promise<CallToolResult>;

  /**
   * Gets a page by its ID from the registry.
   * @param pageId - The ID of the page to retrieve.
   * @returns The page entry or undefined if not found.
   */
  protected getPage(pageId: string): PageEntry | undefined {
    const entry = this.pageRegistry.get(pageId);
    if (entry) {
      assertPageOwnership(entry, this.constructor.name);
    }
    return entry;
  }

  /**
   * Resolves a page by its ID.
   * @param pageId - The page ID.
   * @returns The resolved Page instance.
   * @throws Error if page cannot be resolved or is in extension mode.
   */
  protected resolvePage(pageId: string): Page {
    const entry = this.pageRegistry.get(pageId);
    if (!entry) {
      throw new Error(`Page "${pageId}" not found`);
    }
    assertPageOwnership(entry, this.constructor.name);
    if (!entry.page) {
      throw new Error(`Page "${pageId}" is in extension mode and has no Playwright page`);
    }
    return entry.page;
  }

  /**
   * Resolves a page entry by its ID.
   * @param pageId - The page ID.
   * @returns The resolved PageEntry.
   * @throws Error if page cannot be resolved.
   */
  protected resolvePageEntry(pageId: string): PageEntry {
    const entry = this.pageRegistry.get(pageId);
    if (!entry) {
      throw new Error(`Page "${pageId}" not found`);
    }
    assertPageOwnership(entry, this.constructor.name);
    return entry;
  }

  /**
   * Creates a success response with text content.
   * @param text - The success message or content.
   * @returns A CallToolResult with the content.
   */
  protected success(text: string): CallToolResult {
    return {
      content: [{ type: 'text', text }],
    };
  }

  /**
   * Creates a success response with JSON content.
   * @param data - The data to serialize as JSON.
   * @returns A CallToolResult with the JSON content.
   */
  protected successJson<T>(data: T): CallToolResult {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
  }

  /**
   * Creates a success response with an image.
   * @param base64Data - The base64-encoded image data.
   * @param mimeType - The MIME type of the image (default: image/png).
   * @returns A CallToolResult with the image content.
   */
  protected successImage(base64Data: string, mimeType = 'image/png'): CallToolResult {
    return {
      content: [{ type: 'image', data: base64Data, mimeType }],
    };
  }

  /**
   * Creates an error response.
   * @param message - The error message.
   * @returns A CallToolResult with isError flag set.
   */
  protected error(message: string): CallToolResult {
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }

  /**
   * Wraps execution with standard error handling.
   * @param fn - The async function to execute.
   * @returns The result of the function or an error response.
   */
  protected async safeExecute(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
    try {
      return await fn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.error(message);
    }
  }

  /**
   * Executes a tool with mode-aware routing.
   * If the page is in extension mode, delegates to the Chrome extension.
   * Otherwise, executes the provided Playwright function.
   *
   * @param toolName - The name of the tool being executed
   * @param pageId - The page ID to operate on
   * @param args - Additional arguments for the tool
   * @param playwrightExecutor - Function to execute for Playwright mode
   * @returns The tool execution result
   */
  protected async executeWithMode(
    toolName: string,
    pageId: string,
    args: Record<string, unknown>,
    playwrightExecutor: (context: ToolExecutionContext) => Promise<CallToolResult>,
    options?: ToolExecutionOptions,
  ): Promise<CallToolResult> {
    // Preserve the four-argument call for tools that do not opt into capture options.
    if (options === undefined) return this.toolExecutor.execute(toolName, pageId, args, playwrightExecutor);
    return this.toolExecutor.execute(toolName, pageId, args, playwrightExecutor, options);
  }

  /**
   * Fill or type a `${secret.NAME}` / `${env.NAME}` template for a profile-bound session.
   * Results and errors never carry the value, the template or the selector.
   */
  protected async executeSensitiveInput(request: SensitiveInputRequest): Promise<CallToolResult> {
    const policy = readSensitiveInputPolicy();
    if (!policy) return this.error('Input templates require a profile-bound browser session');
    try {
      const parts = parseInputTemplate(request.template);
      const entry = this.resolvePageEntry(request.pageId);
      this.assertNotCapturing(entry);
      suppressCapture(entry.id, entry.page, {
        runtimeId: getRuntimeSuppressionId(this.pageRegistry),
        generation: policy.generation,
        pageToken: entry.page ?? entry,
      });
      if (entry.page) {
        const maskState = ensureSensitivePageMaskState(entry.page);
        const locator = await request.locate(entry.page);
        await inputPinned(locator, parts, policy, request.timeout, async (handle, value) => {
          await markSensitiveTarget(maskState, handle);
          await request.input(handle, value);
        });
        return this.success(SENSITIVE_INPUT_DONE);
      }
      if (entry.mode !== 'extension' && entry.mode !== 'vm') {
        throw new SensitiveInputError({ message: 'Sensitive input is unavailable in this browser mode' });
      }
      const unreachable = () => Promise.reject(new SensitiveInputError({ message: 'Sensitive input target changed' }));
      // The extension pins the target and reports its frame origin, then rechecks it right before typing.
      const probe = await this.executeWithMode(
        request.toolName,
        entry.id,
        { ...request.args, sensitive: 'probe' },
        unreachable,
      );
      const origin = sensitiveOrigin(probedOrigin(probe));
      const value = await resolveInputTemplate(parts, policy, origin);
      const result = await this.executeWithMode(
        request.toolName,
        entry.id,
        { ...request.args, [request.valueKey]: value, expectedOrigin: origin },
        unreachable,
      );
      if (result.isError) throw new SensitiveInputError({ message: 'Sensitive input failed' });
      return this.success(SENSITIVE_INPUT_DONE);
    } catch (error) {
      return this.error(sensitiveInputMessage(error));
    }
  }

  /** A trace or recording already running would capture the typed value, so sensitive input refuses it. */
  private assertNotCapturing(entry: PageEntry): void {
    const context = entry.context ?? entry.page?.context();
    const recording = this.browserService.getBrowser(entry.browserId)?.extensionRecording;
    if (
      isTracing(context) ||
      entry.page?.video() ||
      (recording !== undefined && recording.pageId === entry.id && recording.active)
    ) {
      throw new SensitiveInputError({ message: 'Stop tracing and recording before sensitive input' });
    }
  }
}

function probedOrigin(result: CallToolResult): string {
  const text = result.content.find((item) => item.type === 'text');
  if (result.isError || !text || text.type !== 'text')
    throw new SensitiveInputError({ message: 'Sensitive input target is unavailable' });
  try {
    const parsed = JSON.parse(text.text) as { origin?: unknown };
    if (typeof parsed.origin === 'string') return parsed.origin;
  } catch {
    // Fall through to the value-free error below.
  }
  throw new SensitiveInputError({ message: 'Sensitive input target is unavailable' });
}
