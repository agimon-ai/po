/**
 * DownloadTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool, queues the click and download capture to the Chrome extension
 * - Chrome writes into a fresh Po-owned folder, so no shared Downloads folder is ever read
 * - Only a CSV that passes the checks below is kept; anything else removes the folder
 *
 * AVOID:
 * - Returning the download URL: it can carry a signature
 * - Renaming a non-CSV file to .csv
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { type Path, Schema } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import { type ElementSelector, ElementSelectorSchema } from '../services/ElementLocatorService.js';
import type { ExtensionTaskQueue } from '../services/ExtensionTaskQueue.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition, ToolFileSystem } from '../types/index.js';
import { browserOutputDirectory } from '../utils/ownerContext.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
export const MAX_DOWNLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const MAX_DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024;
/** The extension answers within `timeoutMs`; the queue waits a little longer so it never trips its recovery circuit first. */
const TASK_MARGIN_MS = 15_000;
const MAX_STEM_LENGTH = 80;
const SENSITIVE_QUERY_PARAMETER = /token|key|secret|auth|sig|session|code|password|credential/i;

export interface DownloadToolInput extends ElementSelector, PageTargetInput {
  /** Wait for the download to finish (ms) */
  timeoutMs?: number;
  /** Largest file to keep (bytes) */
  maxBytes?: number;
  /** Name for the saved file, without extension */
  filename?: string;
  /** Absolute parent folder for the per-download folder. Code mode sets this to the session artifacts. */
  downloadDirectory?: string;
}

export const DownloadToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(MAX_DOWNLOAD_TIMEOUT_MS)
    .optional()
    .default(DEFAULT_DOWNLOAD_TIMEOUT_MS)
    .describe(
      `How long to wait for the download to finish (default ${DEFAULT_DOWNLOAD_TIMEOUT_MS}, max ${MAX_DOWNLOAD_TIMEOUT_MS})`,
    ),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(MAX_DOWNLOAD_MAX_BYTES)
    .optional()
    .default(DEFAULT_DOWNLOAD_MAX_BYTES)
    .describe(`Largest file to keep in bytes (default ${DEFAULT_DOWNLOAD_MAX_BYTES}, max ${MAX_DOWNLOAD_MAX_BYTES})`),
  filename: z.string().optional().describe('Name for the saved file without extension; the extension is always .csv'),
  downloadDirectory: z.string().optional().describe('Absolute parent folder for the download; set by the host'),
});

const ExtensionDownloadSchema = Schema.Struct({
  guid: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
  suggestedFilename: Schema.String,
  receivedBytes: Schema.optional(Schema.Finite),
  totalBytes: Schema.optional(Schema.Finite),
});

export interface SavedDownload {
  path: string;
  filename: string;
  bytes: number;
  sha256: string;
  sourceUrl: string;
}

function clamp(value: number | undefined, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value))) : fallback;
}

/** The page URL without credentials, fragment or signature-like parameters. Empty when it does not parse. */
function sanitizeSourceUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.hash = '';
    const kept = new URLSearchParams();
    for (const [name, value] of url.searchParams) {
      if (!SENSITIVE_QUERY_PARAMETER.test(name)) kept.append(name, value);
    }
    url.search = kept.toString();
    return url.toString();
  } catch {
    return '';
  }
}

function sanitizeStem(value: string): string {
  return value
    .replace(/\.csv$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, MAX_STEM_LENGTH);
}

/** A new empty folder (mode 0700) under a real, non-symlink parent. */
type DownloadFs = Pick<ToolFileSystem, 'lstat' | 'mkdir' | 'readdir' | 'realpath' | 'rename' | 'rm' | 'sha256File'>;

async function createDownloadFolder(
  parent: string | undefined,
  paths: Pick<Path.Path, 'isAbsolute' | 'join'>,
  fs: Pick<DownloadFs, 'lstat' | 'mkdir' | 'realpath'>,
): Promise<string> {
  const base = parent ?? paths.join(await browserOutputDirectory(paths), 'downloads');
  if (!paths.isAbsolute(base) || base.includes('\0')) throw new Error('The download folder must be an absolute path.');
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(base);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe browser download directory.');
  const folder = paths.join(await fs.realpath(base), globalThis.crypto.randomUUID());
  await fs.mkdir(folder, { mode: 0o700 });
  return folder;
}

/** Checks what Chrome wrote, names it `<stem>.csv`, and leaves it as the folder's only file. */
async function keepCsv(
  folder: string,
  reported: typeof ExtensionDownloadSchema.Type,
  requestedName: string | undefined,
  maxBytes: number,
  paths: Pick<Path.Path, 'extname' | 'join' | 'parse'>,
  fs: Pick<DownloadFs, 'lstat' | 'readdir' | 'rename' | 'rm' | 'sha256File'>,
): Promise<Omit<SavedDownload, 'sourceUrl'>> {
  const suggested = paths.parse(
    reported.suggestedFilename
      .replace(/[\\/]+/g, '/')
      .split('/')
      .pop() ?? '',
  );
  if (paths.extname(suggested.base).toLowerCase() !== '.csv') {
    throw new Error(`The download is not a CSV file (Chrome named it "${sanitizeStem(suggested.base) || 'unnamed'}").`);
  }
  const received = paths.join(folder, reported.guid);
  const info = await fs.lstat(received).catch(() => undefined);
  if (!info) throw new Error('The browser reported a download but no file was written.');
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('The downloaded item is not a regular file.');
  if (info.size > maxBytes) throw new Error(`The download is ${info.size} bytes, over the size limit of ${maxBytes}.`);

  const filename = `${sanitizeStem(requestedName ?? suggested.name) || 'download'}.csv`;
  const path = paths.join(folder, filename);
  await fs.rename(received, path);
  for (const entry of await fs.readdir(folder)) {
    if (entry !== filename) await fs.rm(paths.join(folder, entry), { recursive: true, force: true });
  }
  return { path, filename, bytes: info.size, sha256: await fs.sha256File(path) };
}

export class DownloadTool extends BaseTool<DownloadToolInput> {
  static readonly TOOL_NAME = 'browser_download';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly extensionTaskQueue: ExtensionTaskQueue,
    private readonly paths: Pick<Path.Path, 'extname' | 'isAbsolute' | 'join' | 'parse'>,
    private readonly fs: DownloadFs,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return DownloadToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: DownloadTool.TOOL_NAME,
      description:
        'Clicks an element that starts a CSV download in an extension-mode page and saves that one file into a fresh session folder. Returns its path, size, sha256 and the source page URL. Refuses other file types and files over maxBytes.',
      inputSchema: z.toJSONSchema(DownloadToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: DownloadToolInput): Promise<CallToolResult> {
    const pageEntry = this.getPage(input.pageId);
    if (!pageEntry) return this.error(`Page "${input.pageId}" not found`);
    if (pageEntry.mode !== 'extension') {
      return this.error('browser_download works only on pages opened in extension mode.');
    }

    return this.safeExecute(async () => {
      const timeoutMs = clamp(input.timeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS, MAX_DOWNLOAD_TIMEOUT_MS);
      const maxBytes = clamp(input.maxBytes, DEFAULT_DOWNLOAD_MAX_BYTES, MAX_DOWNLOAD_MAX_BYTES);
      const folder = await createDownloadFolder(input.downloadDirectory, this.paths, this.fs);
      try {
        const task = await this.extensionTaskQueue.queueTask(
          DownloadTool.TOOL_NAME,
          {
            pageId: input.pageId,
            uid: input.uid,
            role: input.role,
            name: input.name,
            label: input.label,
            placeholder: input.placeholder,
            testId: input.testId,
            text: input.text,
            exact: input.exact,
            selector: input.selector,
            xpath: input.xpath,
            frame: input.frame,
            downloadPath: folder,
            timeoutMs,
            maxBytes,
          },
          timeoutMs + TASK_MARGIN_MS,
          pageEntry.browserId,
        );
        const text = (task.result?.content?.[0] as { text?: string } | undefined)?.text ?? '';
        if (!task.success || task.result?.isError) throw new Error(task.error ?? (text || 'The download failed.'));

        const reported = Schema.decodeUnknownOption(ExtensionDownloadSchema)(JSON.parse(text));
        if (reported._tag === 'None') throw new Error('The extension returned an unusable download result.');
        const saved = await keepCsv(folder, reported.value, input.filename, maxBytes, this.paths, this.fs);
        return this.successJson({ ...saved, sourceUrl: sanitizeSourceUrl(pageEntry.url) });
      } catch (error) {
        await this.fs.rm(folder, { recursive: true, force: true });
        throw error;
      }
    });
  }
}
