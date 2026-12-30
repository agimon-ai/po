/**
 * PdfTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Session-based page resolution with optional pageId override
 * - JSON Schema validation for inputs
 * - Saves PDF to temp directory with returned path
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { type Path, Result } from 'effect';
import { Base64 } from 'effect/encoding';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import type { ExtensionTaskQueue } from '../services/ExtensionTaskQueue.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition, ToolFileSystem } from '../types/index.js';
import { browserOutputPath } from '../utils/ownerContext.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface PdfToolInput extends PageTargetInput {
  /** Paper format */
  format?: 'Letter' | 'Legal' | 'Tabloid' | 'Ledger' | 'A0' | 'A1' | 'A2' | 'A3' | 'A4' | 'A5' | 'A6';
  /** Print background graphics */
  printBackground?: boolean;
  /** Landscape orientation */
  landscape?: boolean;
  /** Page scale (0.1 to 2) */
  scale?: number;
  /** Top margin (e.g., '1cm', '0.5in') */
  marginTop?: string;
  /** Bottom margin */
  marginBottom?: string;
  /** Left margin */
  marginLeft?: string;
  /** Right margin */
  marginRight?: string;
  /** Custom filename (without extension) */
  filename?: string;
}

export const PdfToolInputSchema = z.object({
  pageId: z.string().describe('Page ID to operate on'),
  format: z
    .enum(['Letter', 'Legal', 'Tabloid', 'Ledger', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6'])
    .optional()
    .default('Letter')
    .describe('Paper format'),
  printBackground: z.boolean().optional().default(false).describe('Print background graphics'),
  landscape: z.boolean().optional().default(false).describe('Landscape orientation'),
  scale: z.number().min(0.1).max(2).optional().default(1).describe('Page scale (0.1 to 2)'),
  marginTop: z.string().optional().describe('Top margin (e.g., "1cm", "0.5in")'),
  marginBottom: z.string().optional().describe('Bottom margin'),
  marginLeft: z.string().optional().describe('Left margin'),
  marginRight: z.string().optional().describe('Right margin'),
  filename: z.string().optional().describe('Custom filename without extension'),
});

export class PdfTool extends BaseTool<PdfToolInput> {
  static readonly TOOL_NAME = 'browser_pdf';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly extensionTaskQueue: ExtensionTaskQueue,
    private readonly paths: Pick<Path.Path, 'basename' | 'join'>,
    private readonly fs: Pick<ToolFileSystem, 'writeFile'>,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return PdfToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: PdfTool.TOOL_NAME,
      description:
        'Generates a PDF of the page with configurable format options. Saves to temp directory and returns the file path.',
      inputSchema: z.toJSONSchema(PdfToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: PdfToolInput): Promise<CallToolResult> {
    const pageEntry = this.getPage(input.pageId);
    if (!pageEntry) {
      return this.error(`Page "${input.pageId}" not found`);
    }

    if (pageEntry.mode === 'extension') {
      return this.safeExecute(async () => {
        const filename = input.filename ?? `page-${globalThis.crypto.randomUUID()}`;
        const filePath = await browserOutputPath(`${filename}.pdf`, this.paths);
        const taskResult = await this.extensionTaskQueue.queueTask(
          PdfTool.TOOL_NAME,
          {
            pageId: input.pageId,
            format: input.format,
            printBackground: input.printBackground,
            landscape: input.landscape,
            scale: input.scale,
            marginTop: input.marginTop,
            marginBottom: input.marginBottom,
            marginLeft: input.marginLeft,
            marginRight: input.marginRight,
            filename,
          },
          undefined,
          pageEntry.browserId,
        );
        const payload = JSON.parse((taskResult.result?.content?.[0] as { text?: string })?.text ?? '{}') as {
          pdfBase64?: string;
        };
        if (!payload.pdfBase64) {
          throw new Error('Extension mode PDF generation returned no data');
        }

        await this.fs.writeFile(filePath, Result.getOrThrow(Base64.decodeLenient(payload.pdfBase64)));
        return this.success(`PDF saved to: ${filePath}`);
      });
    }

    return this.executeWithMode(
      PdfTool.TOOL_NAME,
      input.pageId,
      input as unknown as Record<string, unknown>,
      async () => {
        const page = this.resolvePage(input.pageId);

        const filename = input.filename ?? `page-${globalThis.crypto.randomUUID()}`;
        const filePath = await browserOutputPath(`${filename}.pdf`, this.paths);

        await page.pdf({
          path: filePath,
          format: input.format ?? 'Letter',
          printBackground: input.printBackground ?? false,
          landscape: input.landscape ?? false,
          scale: input.scale ?? 1,
          margin: {
            top: input.marginTop,
            bottom: input.marginBottom,
            left: input.marginLeft,
            right: input.marginRight,
          },
        });

        return this.success(`PDF saved to: ${filePath}`);
      },
    );
  }
}
