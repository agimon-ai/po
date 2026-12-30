/**
 * ExtensionToolDelegator Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with typed mock stubs
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies with strongly-typed stubs
 * - Test behavior, not implementation
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index';
import { ExtensionTargetRecoveringError } from '../../src/dataTypes/extensionTaskErrors';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue';
import { ExtensionToolDelegator } from '../../src/services/ExtensionToolDelegator';

// Tool name constants
const TOOL_BROWSER_NAVIGATE = 'browser_navigate';
const TOOL_BROWSER_CLICK = 'browser_click';
const TOOL_BROWSER_FILL = 'browser_fill';
const TOOL_BROWSER_INSPECT_ELEMENT = 'browser_inspect_element';
const TOOL_BROWSER_RESOLVE_LOCATOR = 'browser_resolve_locator';
const TOOL_BROWSER_SCREENSHOT = 'browser_screenshot';
const TOOL_BROWSER_SNAPSHOT = 'browser_snapshot';
const TOOL_BROWSER_PDF = 'browser_pdf';
const TOOL_BROWSER_LAUNCH = 'browser_launch';
const TOOL_RUN_SPEC = 'run_spec';
const TOOL_UNKNOWN = 'unknown_tool';

const SUPPORTED_TOOLS = [
  TOOL_BROWSER_NAVIGATE,
  TOOL_BROWSER_CLICK,
  TOOL_BROWSER_FILL,
  TOOL_BROWSER_INSPECT_ELEMENT,
  TOOL_BROWSER_RESOLVE_LOCATOR,
  TOOL_BROWSER_SNAPSHOT,
  TOOL_BROWSER_PDF,
] as const;
const UNSUPPORTED_TOOLS = [TOOL_UNKNOWN] as const;
const NOT_APPLICABLE_TOOLS = [TOOL_BROWSER_LAUNCH, TOOL_RUN_SPEC] as const;
const APPLICABLE_TOOLS = [TOOL_BROWSER_NAVIGATE, TOOL_BROWSER_CLICK] as const;
const MIN_SUPPORTED_TOOL_COUNT = 10;

// Error message constants
const ERROR_NOT_AVAILABLE = 'not available in Chrome extension mode';
const ERROR_NOT_IMPLEMENTED = 'not yet implemented';
const ERROR_NOT_CONNECTED = 'not connected';
const ERROR_ELEMENT_NOT_FOUND = 'Element not found';

// Test data constants
const TEST_URL = 'https://example.com';
const TEST_TASK_ID = 'test-id';
const TEST_SELECTOR = '#missing';
const CONTENT_TYPE_TEXT = 'text';
const ZERO_PENDING_TASKS = 0;
const NAVIGATED_SUCCESS_TEXT = 'Navigated successfully';

/**
 * Stub interface matching the consumed surface of ExtensionTaskQueue.
 * Only the methods used by ExtensionToolDelegator are included.
 */
interface TaskQueueStub {
  getConnectionStatus: ReturnType<typeof vi.fn>;
  queueTask: ReturnType<typeof vi.fn>;
}

describe('ExtensionToolDelegator', () => {
  let delegator: ExtensionToolDelegator;
  let mockTaskQueue: TaskQueueStub;
  let tempDirs: string[];

  beforeEach(() => {
    tempDirs = [];
    mockTaskQueue = {
      getConnectionStatus: vi.fn().mockReturnValue({ connected: false, pendingTasks: ZERO_PENDING_TASKS }),
      queueTask: vi.fn(),
    };
    delegator = new ExtensionToolDelegator(mockTaskQueue as unknown as ExtensionTaskQueue, path, nodeToolFs());
  });

  afterEach(() => {
    for (const tempDir of tempDirs) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('isToolSupported()', () => {
    it('should return true for supported tools', () => {
      for (const tool of SUPPORTED_TOOLS) {
        expect(delegator.isToolSupported(tool)).toBe(true);
      }
    });

    it('should return false for unsupported tools', () => {
      for (const tool of UNSUPPORTED_TOOLS) {
        expect(delegator.isToolSupported(tool)).toBe(false);
      }
    });
  });

  describe('isToolNotApplicable()', () => {
    it('should return true for not applicable tools', () => {
      for (const tool of NOT_APPLICABLE_TOOLS) {
        expect(delegator.isToolNotApplicable(tool)).toBe(true);
      }
    });

    it('should return false for applicable tools', () => {
      for (const tool of APPLICABLE_TOOLS) {
        expect(delegator.isToolNotApplicable(tool)).toBe(false);
      }
    });
  });

  describe('executeTool()', () => {
    it('should return error for not applicable tools', async () => {
      const result = await delegator.executeTool(TOOL_BROWSER_LAUNCH, {});

      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        type: CONTENT_TYPE_TEXT,
        text: expect.stringContaining(ERROR_NOT_AVAILABLE),
      });
    });

    it('should return error for unsupported tools', async () => {
      const result = await delegator.executeTool(TOOL_UNKNOWN, {});

      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        type: CONTENT_TYPE_TEXT,
        text: expect.stringContaining(ERROR_NOT_IMPLEMENTED),
      });
    });

    it('should return error when extension is not connected', async () => {
      const result = await delegator.executeTool(TOOL_BROWSER_NAVIGATE, { url: TEST_URL });

      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        type: CONTENT_TYPE_TEXT,
        text: expect.stringContaining(ERROR_NOT_CONNECTED),
      });
    });

    it('should delegate to task queue when connected', async () => {
      const expectedContent = [{ type: CONTENT_TYPE_TEXT, text: NAVIGATED_SUCCESS_TEXT }];
      mockTaskQueue.getConnectionStatus.mockReturnValue({
        connected: true,
        pendingTasks: ZERO_PENDING_TASKS,
      });
      mockTaskQueue.queueTask.mockResolvedValue({
        taskId: TEST_TASK_ID,
        success: true,
        result: { content: expectedContent },
      });

      const result = await delegator.executeTool(TOOL_BROWSER_NAVIGATE, { url: TEST_URL });

      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual(expectedContent);
      expect(mockTaskQueue.queueTask).toHaveBeenCalledWith(TOOL_BROWSER_NAVIGATE, { url: TEST_URL }, undefined);
    });

    it('should use the requested tool timeout for extension transport', async () => {
      mockTaskQueue.getConnectionStatus.mockReturnValue({ connected: true, pendingTasks: ZERO_PENDING_TASKS });
      mockTaskQueue.queueTask.mockResolvedValue({
        taskId: TEST_TASK_ID,
        success: true,
        result: { content: [{ type: CONTENT_TYPE_TEXT, text: NAVIGATED_SUCCESS_TEXT }] },
      });

      await delegator.executeTool(TOOL_BROWSER_NAVIGATE, { url: TEST_URL, timeout: 1234 });

      expect(mockTaskQueue.queueTask).toHaveBeenCalledWith(
        TOOL_BROWSER_NAVIGATE,
        { url: TEST_URL, timeout: 1234 },
        1234,
      );
    });

    it('should return error result from extension', async () => {
      mockTaskQueue.getConnectionStatus.mockReturnValue({
        connected: true,
        pendingTasks: ZERO_PENDING_TASKS,
      });
      mockTaskQueue.queueTask.mockResolvedValue({
        taskId: TEST_TASK_ID,
        success: false,
        error: ERROR_ELEMENT_NOT_FOUND,
      });

      const result = await delegator.executeTool(TOOL_BROWSER_CLICK, { selector: TEST_SELECTOR });

      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        type: CONTENT_TYPE_TEXT,
        text: ERROR_ELEMENT_NOT_FOUND,
      });
    });

    it('should return structured recovery information while a target requires recovery', async () => {
      mockTaskQueue.getConnectionStatus.mockReturnValue({
        connected: true,
        pendingTasks: ZERO_PENDING_TASKS,
      });
      mockTaskQueue.queueTask.mockRejectedValue(new ExtensionTargetRecoveringError({ targetKey: 'page-1' }));

      const result = await delegator.executeTool(TOOL_BROWSER_CLICK, { pageId: 'page-1' });

      expect(result).toMatchObject({
        structuredContent: {
          error: {
            code: 'BROWSER_EXTENSION_TARGET_RECOVERING',
            retryable: true,
            targetKey: 'page-1',
            targetState: 'recovery_required',
            retryAfterMs: 0,
          },
        },
        isError: true,
      });
      expect(result.content[0]).toMatchObject({
        type: CONTENT_TYPE_TEXT,
        text: expect.stringContaining('Run browser_handle_dialog, browser_reload, or browser_close_page'),
      });
    });

    it('should save extension screenshots when a path is provided', async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'browse-tool-delegator-'));
      tempDirs.push(tempDir);
      const outputPath = join(tempDir, 'capture.png');
      mockTaskQueue.getConnectionStatus.mockReturnValue({
        connected: true,
        pendingTasks: ZERO_PENDING_TASKS,
      });
      mockTaskQueue.queueTask.mockResolvedValue({
        taskId: TEST_TASK_ID,
        success: true,
        result: {
          content: [
            {
              type: 'image',
              data: Buffer.from('delegator-screenshot').toString('base64'),
              mimeType: 'image/png',
            },
          ],
        },
      });

      const result = await delegator.executeTool(TOOL_BROWSER_SCREENSHOT, { path: outputPath });

      expect(result.isError).toBeUndefined();
      expect(result.content[0]).toMatchObject({
        type: CONTENT_TYPE_TEXT,
        text: `Screenshot saved to: ${outputPath}`,
      });
      expect(readFileSync(outputPath, 'utf8')).toBe('delegator-screenshot');
    });
  });

  describe('getSupportedTools()', () => {
    it('should return list of supported tools', () => {
      const tools = delegator.getSupportedTools();

      for (const tool of SUPPORTED_TOOLS) {
        expect(tools).toContain(tool);
      }
      expect(tools.length).toBeGreaterThan(MIN_SUPPORTED_TOOL_COUNT);
    });
  });

  describe('getNotApplicableTools()', () => {
    it('should return list of not applicable tools', () => {
      const tools = delegator.getNotApplicableTools();

      for (const tool of NOT_APPLICABLE_TOOLS) {
        expect(tools).toContain(tool);
      }
    });
  });
});
