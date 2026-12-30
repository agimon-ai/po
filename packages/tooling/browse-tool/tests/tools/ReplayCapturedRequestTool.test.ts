/**
 * ReplayCapturedRequestTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test that only extension mode can replay
 */

import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import {
  ReplayCapturedRequestTool,
  ReplayCapturedRequestToolInputSchema,
} from '../../src/tools/ReplayCapturedRequestTool';

function createMockPageEntry(id: string): PageEntry {
  return {
    id,
    page: {} as unknown as Page,
    url: 'https://example.com',
    title: 'Example Page',
    browserId: 'browser-1',
    createdAt: new Date(),
  } as unknown as PageEntry;
}

describe('ReplayCapturedRequestTool', () => {
  let execute: ReturnType<typeof vi.fn>;
  let tool: ReplayCapturedRequestTool;

  beforeEach(() => {
    const registry = { get: vi.fn().mockReturnValue(createMockPageEntry('page-1')) } as unknown as IPageRegistry;
    execute = vi.fn(
      (
        _toolName: string,
        _pageId: string,
        _args: Record<string, unknown>,
        playwrightExecutor: () => Promise<unknown>,
      ) => playwrightExecutor(),
    );
    tool = new ReplayCapturedRequestTool(
      registry,
      { getBrowser: vi.fn().mockReturnValue(undefined) } as unknown as IBrowserService,
      { execute } as unknown as ToolExecutor,
    );
  });

  it('has the replay tool name and requires every identity the extension checks', () => {
    const definition = tool.getDefinition();

    expect(definition.name).toBe('browser_replay_captured_request');
    expect(definition.description).toContain('extension mode');
    expect(definition.inputSchema.required).toEqual(
      expect.arrayContaining(['pageId', 'captureId', 'requestId', 'field', 'value']),
    );
  });

  it('accepts a number or a string value, and nothing that could carry a request of its own', () => {
    const base = { pageId: 'page-1', captureId: 'capture-12345678', requestId: 'cap-1', field: 'json:/offset' };

    expect(ReplayCapturedRequestToolInputSchema.safeParse({ ...base, value: 25 }).success).toBe(true);
    for (const value of ['25', -1, 'next-cursor', 'x'.repeat(2048)]) {
      expect(ReplayCapturedRequestToolInputSchema.safeParse({ ...base, value }).success, String(value)).toBe(true);
    }
    for (const value of [null, true, {}, [], 1.5, Number.MAX_SAFE_INTEGER + 1, 'x'.repeat(2049)]) {
      expect(ReplayCapturedRequestToolInputSchema.safeParse({ ...base, value }).success, JSON.stringify(value)).toBe(
        false,
      );
    }
    expect(ReplayCapturedRequestToolInputSchema.safeParse({ ...base, value: 25, url: 'https://x.test' }).success).toBe(
      false,
    );
    expect(ReplayCapturedRequestToolInputSchema.safeParse({ ...base, value: 25, headers: {} }).success).toBe(false);
    expect(ReplayCapturedRequestToolInputSchema.safeParse({ ...base, requestId: 'req-1', value: 25 }).success).toBe(
      false,
    );
    expect(ReplayCapturedRequestToolInputSchema.safeParse({ ...base, captureId: 'short', value: 25 }).success).toBe(
      false,
    );
  });

  it('refuses outside extension mode', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      captureId: 'capture-12345678',
      requestId: 'cap-1',
      field: 'json:/offset',
      value: 25,
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('extension mode');
    expect(execute).toHaveBeenCalledWith(
      'browser_replay_captured_request',
      'page-1',
      expect.objectContaining({ requestId: 'cap-1' }),
      expect.any(Function),
    );
  });
});
