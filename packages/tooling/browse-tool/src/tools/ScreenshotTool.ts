/**
 * ScreenshotTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution with optional pageId override
 * - JSON Schema validation for inputs
 * - Saves screenshots to temp directory with returned path
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Path } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import { getRuntimeSuppressionId, isPageCaptureSuppressed } from '../services/SensitiveInputPolicy.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition, ToolFileSystem } from '../types/index.js';
import { browserOutputPath } from '../utils/ownerContext.js';
import { BaseTool, getSensitivePageMaskState, type PageTargetInput } from './BaseTool.js';

const CAPTURE_SUPPRESSED = 'Capture is suppressed on a page that received sensitive input';
const SCREENSHOT_WITHHELD = 'Screenshot withheld because sensitive fields could not be safely masked';
const SELECTOR_SUPPRESSED =
  'Selector screenshots are disabled on a page that received sensitive input; capture the page instead';

/**
 * Conservative Playwright mask selectors applied across all frames on pages after sensitive input.
 * Masking every input, textarea, and editable element ensures re-rendered, revealed, type="text",
 * and marker-stripped fields remain masked while keeping page status and controls usable.
 */
export const SENSITIVE_MASK_SELECTORS = [
  'input',
  'textarea',
  '[contenteditable]:not([contenteditable="false" i])',
] as const;

export function buildSensitiveMaskSelector(markerAttr?: string): string {
  return markerAttr
    ? [`[${markerAttr}="1"]`, ...SENSITIVE_MASK_SELECTORS].join(', ')
    : SENSITIVE_MASK_SELECTORS.join(', ');
}

export interface ScreenshotClip {
  /** X coordinate of the top-left corner */
  x: number;
  /** Y coordinate of the top-left corner */
  y: number;
  /** Width of the clipping region */
  width: number;
  /** Height of the clipping region */
  height: number;
}

export interface ScreenshotToolInput extends PageTargetInput {
  /** Capture full page scrollable area */
  fullPage?: boolean;
  /** Hide password inputs with Playwright masks; has no effect in extension mode. */
  maskPasswords?: boolean;
  /** CSS selector for element to screenshot */
  selector?: string;
  /** Clip region to capture (x, y, width, height in pixels) */
  clip?: ScreenshotClip;
  /** Image format */
  type?: 'png' | 'jpeg';
  /** Quality for jpeg (0-100) */
  quality?: number;
  /** Omit background for transparent PNG */
  omitBackground?: boolean;
  /** Custom filename (without extension) */
  filename?: string;
  /** Explicit output path */
  path?: string;
}

export const ScreenshotToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  fullPage: z.boolean().optional().default(false).describe('Capture full page scrollable area'),
  maskPasswords: z.boolean().optional().describe('Mask password inputs in Playwright screenshots'),
  selector: z.string().optional().describe('CSS selector for element to screenshot'),
  clip: z
    .object({
      x: z.number().min(0).describe('X coordinate of top-left corner'),
      y: z.number().min(0).describe('Y coordinate of top-left corner'),
      width: z.number().min(1).describe('Width of clipping region'),
      height: z.number().min(1).describe('Height of clipping region'),
    })
    .optional()
    .describe('Clip region to capture by coordinates (cannot be used with selector)'),
  type: z.enum(['png', 'jpeg']).optional().default('png').describe('Image format'),
  quality: z.number().min(0).max(100).optional().describe('Quality for jpeg format (0-100)'),
  omitBackground: z.boolean().optional().default(false).describe('Omit background for transparent PNG'),
  filename: z.string().optional().describe('Custom filename without extension'),
  path: z.string().optional().describe('Explicit output path for the screenshot'),
});

export class ScreenshotTool extends BaseTool<ScreenshotToolInput> {
  static readonly TOOL_NAME = 'browser_screenshot';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly paths: Pick<Path.Path, 'basename' | 'join'>,
    private readonly fs: Pick<ToolFileSystem, 'writeFile'>,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ScreenshotToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ScreenshotTool.TOOL_NAME,
      description:
        'Captures a screenshot of the page or specific element. Saves to temp directory and returns the file path.',
      inputSchema: z.toJSONSchema(ScreenshotToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ScreenshotToolInput): Promise<CallToolResult> {
    return this.executeWithMode(
      ScreenshotTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async (context) => {
        const page = this.resolvePage(input.pageId);
        const runtimeId = getRuntimeSuppressionId(this.pageRegistry);
        const suppressedAtStart =
          context?.captureSuppressedAtStart === true || isPageCaptureSuppressed(input.pageId, runtimeId, page);

        // Validate that clip and selector cannot be used together
        if (input.clip && input.selector) {
          throw new Error('Cannot use both clip and selector options together');
        }

        const imageType = input.type ?? 'png';
        const filename = input.filename ?? `screenshot-${globalThis.crypto.randomUUID()}`;
        const filePath = input.path?.trim()
          ? input.path
          : await browserOutputPath(`${filename}.${imageType}`, this.paths);

        if (suppressedAtStart) {
          if (input.selector) {
            return this.error(SELECTOR_SUPPRESSED);
          }

          const maskState = getSensitivePageMaskState(page);
          if (!maskState || maskState.unsafe || typeof page.frames !== 'function') {
            return this.error(SCREENSHOT_WITHHELD);
          }

          const capturedFrames = page.frames();
          if (capturedFrames.length === 0 || capturedFrames.some((frame) => typeof frame.locator !== 'function')) {
            return this.error(SCREENSHOT_WITHHELD);
          }

          // For non-form targets (e.g. closed shadow hosts or custom elements), verify the marker still exists
          // so attribute stripping/tampering fails closed.
          if (maskState.hasNonFormTarget) {
            const markerPresent = await hasMarkedElement(capturedFrames, maskState.markerAttr);
            if (!markerPresent) {
              return this.error(SCREENSHOT_WITHHELD);
            }
          }

          const markedCount = maskState.markedCount;
          const maskSelector = buildSensitiveMaskSelector(maskState.markerAttr);
          const mask = capturedFrames.map((frame) => frame.locator(maskSelector));
          const capturedFrameSet = new Set(capturedFrames);

          if (typeof page.screenshot !== 'function') {
            return this.error(`Page "${input.pageId}" does not support screenshots in the current browser mode`);
          }
          const buffer = await page.screenshot({
            type: imageType,
            fullPage: input.fullPage ?? false,
            omitBackground: input.omitBackground ?? false,
            quality: imageType === 'jpeg' ? input.quality : undefined,
            mask,
            clip: input.clip,
          });

          if (!(buffer instanceof Uint8Array) || getSensitivePageMaskState(page) !== maskState || maskState.unsafe) {
            return this.error(SCREENSHOT_WITHHELD);
          }
          const currentFrames = page.frames();
          if (currentFrames.some((frame) => !capturedFrameSet.has(frame))) {
            return this.error(SCREENSHOT_WITHHELD);
          }
          if (maskState.hasNonFormTarget) {
            const markerStillPresent = await hasMarkedElement(currentFrames, maskState.markerAttr);
            if (!markerStillPresent) {
              return this.error(SCREENSHOT_WITHHELD);
            }
          }
          if (
            getSensitivePageMaskState(page) !== maskState ||
            maskState.unsafe ||
            maskState.markedCount !== markedCount
          ) {
            return this.error(SCREENSHOT_WITHHELD);
          }
          await this.fs.writeFile(filePath, buffer);
          return this.success(`Screenshot saved to: ${filePath}`);
        }

        const mask = input.maskPasswords
          ? page.frames().map((frame) => frame.locator('input[type="password"]'))
          : undefined;

        let buffer: Uint8Array;
        if (input.selector) {
          if (typeof page.$ !== 'function') {
            return this.error(`Page "${input.pageId}" does not support selector screenshots`);
          }
          const element = await page.$(input.selector);
          if (!element) {
            throw new Error(`Element not found: ${input.selector}`);
          }
          if (typeof element.screenshot !== 'function') {
            return this.error(`Element "${input.selector}" does not support screenshots`);
          }
          buffer = await element.screenshot({
            type: imageType,
            omitBackground: input.omitBackground ?? false,
            quality: imageType === 'jpeg' ? input.quality : undefined,
            mask,
          });
        } else {
          if (typeof page.screenshot !== 'function') {
            return this.error(`Page "${input.pageId}" does not support screenshots in the current browser mode`);
          }
          buffer = await page.screenshot({
            type: imageType,
            fullPage: input.fullPage ?? false,
            omitBackground: input.omitBackground ?? false,
            quality: imageType === 'jpeg' ? input.quality : undefined,
            mask,
            clip: input.clip,
          });
        }

        if (isPageCaptureSuppressed(input.pageId, runtimeId, page)) {
          return this.error(CAPTURE_SUPPRESSED);
        }

        await this.fs.writeFile(filePath, buffer);
        return this.success(`Screenshot saved to: ${filePath}`);
      },
      { allowMaskedPlaywrightScreenshot: true },
    );
  }
}

async function hasMarkedElement(
  frames: ReadonlyArray<{ locator(selector: string): { count?: () => Promise<number> } }>,
  markerAttr: string,
): Promise<boolean> {
  const selector = `[${markerAttr}="1"]`;
  try {
    for (const frame of frames) {
      const locator = frame.locator(selector);
      if (typeof locator.count !== 'function') {
        return false;
      }
      if ((await locator.count()) > 0) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}
