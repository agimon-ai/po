/**
 * SnapshotTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution with optional pageId override
 * - JSON Schema validation for inputs
 * - Returns accessibility tree snapshot preferred for LLM processing
 */

const textEncoder = new TextEncoder();

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Path } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition, ToolFileSystem } from '../types/index.js';
import { browserOutputPath } from '../utils/ownerContext.js';
import { createSmartDiff, searchSnapshot } from '../utils/snapshotText.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

/** Default threshold in bytes for when to save snapshot to file vs return inline */
const DEFAULT_SIZE_THRESHOLD = 10000;

/** Pages whose last snapshot is kept for diffing; oldest entries are evicted first. */
const MAX_BASELINES = 50;

export interface SnapshotToolInput extends PageTargetInput {
  /** Root element selector for partial snapshot (defaults to 'body') */
  root?: string;
  /** Size threshold in bytes; snapshots larger than this are saved to file (default: 10000) */
  sizeThreshold?: number;
  /** Return the full snapshot instead of a diff against the previous one */
  fresh?: boolean;
  /** Return an inline full or searched tree without reading or changing the diff baseline. */
  peek?: boolean;
  /** Return only lines containing this text (up to 10 matches with 5 lines of context) */
  search?: string;
}

export const SnapshotToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  root: z.string().optional().describe('CSS selector for root element to snapshot (defaults to body)'),
  sizeThreshold: z
    .number()
    .optional()
    .default(10000)
    .describe('Size threshold in bytes; snapshots larger than this are saved to file (default: 10000)'),
  fresh: z
    .boolean()
    .optional()
    .describe(
      'Return the full snapshot. By default a repeat snapshot of the same page and URL returns only the diff since the previous one.',
    ),
  peek: z.boolean().optional().describe('Read an inline snapshot without changing the diff baseline'),
  search: z
    .string()
    .optional()
    .describe('Return only lines containing this text (case-insensitive, up to 10 matches with 5 lines of context).'),
});

export class SnapshotTool extends BaseTool<SnapshotToolInput> {
  static readonly TOOL_NAME = 'browser_snapshot';

  /** Last full snapshot per page and root, used as the diff baseline. Insertion order doubles as LRU order. */
  private readonly baselines = new Map<string, { url: string; snapshot: string }>();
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
    return SnapshotToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: SnapshotTool.TOOL_NAME,
      description:
        'Returns the accessibility tree snapshot of the page. Preferred for LLM processing as it provides structured, semantic information about page content. Repeat snapshots of the same URL return a diff since the previous snapshot; pass fresh for the full tree or search to find specific lines.',
      inputSchema: z.toJSONSchema(SnapshotToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: SnapshotToolInput): Promise<CallToolResult> {
    // Both modes return `URL: <url>\n<snapshot lines>`; diff, search and the
    // file-save threshold are applied here so Playwright and extension pages behave the same.
    const raw = await this.executeWithMode(
      SnapshotTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);
        const snapshot = await this.captureSnapshot(page, input.root);
        if (!snapshot) {
          return this.success('No accessibility tree available for this page');
        }
        return this.success(`URL: ${page.url()}\n${snapshot}`);
      },
    );

    const rawText = raw.isError ? undefined : (raw.content[0] as { text?: string } | undefined)?.text;
    const match = rawText?.match(/^URL: (.*)\n([\s\S]*)$/);
    if (!match) {
      return raw;
    }
    const [, url = '', snapshot = ''] = match;

    return this.safeExecute(async () => {
      const body = input.search
        ? searchSnapshot(snapshot, input.search)
        : input.peek
          ? snapshot
          : this.diffAgainstBaseline(`${input.pageId}|${input.root ?? ''}`, url, snapshot, input.fresh);
      const text = `URL: ${url}\n${body}`;

      const sizeThreshold = input.peek ? 256 * 1024 : (input.sizeThreshold ?? DEFAULT_SIZE_THRESHOLD);
      if (textEncoder.encode(text).byteLength <= sizeThreshold) {
        return this.success(text);
      }

      if (input.peek) return this.error('The inline snapshot exceeds 256 KiB. Use search or a narrower root.');

      // Save large snapshot to temp file
      const filePath = await browserOutputPath(`snapshot-${globalThis.crypto.randomUUID()}.yaml`, this.paths);
      await this.fs.writeFile(filePath, text, 'utf-8');
      return this.success(`Snapshot saved to: ${filePath}`);
    });
  }

  /**
   * Records `snapshot` as the new baseline and returns what the agent needs to see:
   * the full text on first sight, a URL change, or `fresh`; otherwise a diff or a no-change line.
   * Diff rule adapted from playwriter/src/executor.ts.
   */
  private diffAgainstBaseline(key: string, url: string, snapshot: string, fresh?: boolean): string {
    const previous = this.baselines.get(key);
    this.baselines.delete(key);
    this.baselines.set(key, { url, snapshot });
    if (this.baselines.size > MAX_BASELINES) {
      const oldest = this.baselines.keys().next().value;
      if (oldest !== undefined) this.baselines.delete(oldest);
    }

    if (fresh || !previous || previous.url !== url) {
      return snapshot;
    }

    const diff = createSmartDiff(previous.snapshot, snapshot);
    if (diff.type === 'no-change') {
      return 'No changes since the previous snapshot. Pass fresh: true for the full tree.';
    }
    if (diff.type === 'diff') {
      return `Diff since the previous snapshot (pass fresh: true for the full tree):\n${diff.content}`;
    }
    return snapshot;
  }
  private async captureSnapshot(page: import('playwright').Page, requestedRoot?: string): Promise<string | null> {
    const selectors = requestedRoot ? [requestedRoot] : ['body', 'html'];
    const failures: unknown[] = [];
    const attempts = requestedRoot ? 1 : 2;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await page.waitForTimeout(250);
      for (const selector of selectors) {
        const locator = page.locator(selector).first();
        if ((await locator.count()) === 0) continue;
        try {
          return await locator.ariaSnapshot();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Could not capture the accessibility tree');
    throw new Error(`Root element not found: ${requestedRoot ?? 'body/html'}`);
  }
}
