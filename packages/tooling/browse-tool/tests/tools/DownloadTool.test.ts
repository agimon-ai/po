import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { basename, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import type { IBrowserService } from '../../src/services/BrowserService.js';
import type { ExtensionTaskQueue, ExtensionTaskResult } from '../../src/services/ExtensionTaskQueue.js';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry.js';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { DownloadTool, type DownloadToolInput } from '../../src/tools/DownloadTool.js';
import { runWithOwner } from '../../src/utils/ownerContext.js';

const CSV = 'Keyword,Volume\nlinear alternative,1200\n';
const PAGE_URL = 'https://user:pass@app.example.com/competitive-analysis/content-gap?target=example.com&token=abc#frag';

function pageEntry(mode: 'playwright' | 'extension', url = PAGE_URL): PageEntry {
  return {
    id: 'page-1',
    mode,
    browserId: 'browser-seo',
    url,
    title: 'Content gap',
    createdAt: new Date(),
    lastAccessedAt: new Date(),
  } as unknown as PageEntry;
}

function payload(overrides: Record<string, unknown> = {}): ExtensionTaskResult {
  return {
    taskId: 'task-1',
    success: true,
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            guid: 'a1b2c3d4-0000-4000-8000-000000000001',
            suggestedFilename: 'example.com-report.csv',
            receivedBytes: CSV.length,
            totalBytes: CSV.length,
            ...overrides,
          }),
        },
      ],
    },
  };
}

describe('DownloadTool', () => {
  let root: string;
  let registry: IPageRegistry;
  let queueTask: ReturnType<typeof vi.fn>;
  let tool: DownloadTool;

  /** Behaves like Chrome with allowAndName: the file lands in downloadPath under its GUID. */
  function chromeWrites(content: string | Buffer, result: ExtensionTaskResult = payload()): void {
    queueTask.mockImplementation(async (_tool: string, args: Record<string, unknown>) => {
      const guid = JSON.parse(result.result?.content[0]?.text ?? '{}').guid as string;
      await writeFile(join(args.downloadPath as string, guid), content);
      return result;
    });
  }

  function run(input: Partial<DownloadToolInput> = {}) {
    return tool.execute({ pageId: 'page-1', uid: 'e290', downloadDirectory: root, ...input });
  }

  function parse(result: Awaited<ReturnType<DownloadTool['execute']>>): Record<string, unknown> {
    return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'download-tool-')));
    registry = { get: vi.fn().mockReturnValue(pageEntry('extension')) } as unknown as IPageRegistry;
    queueTask = vi.fn();
    tool = new DownloadTool(
      registry,
      {} as IBrowserService,
      {} as ToolExecutor,
      { queueTask } as unknown as ExtensionTaskQueue,
      path,
      nodeToolFs(),
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('describes a tool whose schema takes an element target and bounded limits', () => {
    const definition = tool.getDefinition();
    const properties = definition.inputSchema.properties as Record<string, unknown>;

    expect(definition.name).toBe('browser_download');
    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining(['pageId', 'uid', 'xpath', 'timeoutMs', 'maxBytes', 'filename']),
    );
    expect(tool.getInputSchema().safeParse({ pageId: 'p', timeoutMs: 500_000 }).success).toBe(false);
    expect(tool.getInputSchema().safeParse({ pageId: 'p', maxBytes: 101 * 1024 * 1024 }).success).toBe(false);
  });

  it('fails for an unknown page', async () => {
    vi.mocked(registry.get).mockReturnValue(undefined);

    const result = await run();

    expect(result.isError).toBe(true);
    expect(queueTask).not.toHaveBeenCalled();
  });

  it('is refused outside extension mode', async () => {
    vi.mocked(registry.get).mockReturnValue(pageEntry('playwright'));

    const result = await run();

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('extension');
    expect(queueTask).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it('captures the CSV into a fresh folder and returns its path, size and hash', async () => {
    chromeWrites(CSV);

    const result = await run({ filename: 'Content Gap: Linear!' });

    expect(result.isError).toBeFalsy();
    const download = parse(result);
    const path = download.path as string;
    expect(basename(path)).toBe('Content-Gap-Linear.csv');
    expect(download.filename).toBe('Content-Gap-Linear.csv');
    expect(dirname(dirname(path))).toBe(root);
    expect(await readFile(path, 'utf8')).toBe(CSV);
    expect(download.bytes).toBe(CSV.length);
    expect(download.sha256).toBe(createHash('sha256').update(CSV).digest('hex'));
    expect(await readdir(dirname(path))).toEqual(['Content-Gap-Linear.csv']);
    expect((await stat(dirname(path))).mode & 0o077).toBe(0);
  });

  it('names the file from the suggested name when none is given', async () => {
    chromeWrites(CSV);

    const download = parse(await run());

    expect(download.filename).toBe('example.com-report.csv');
  });

  it('sends the target, limits and a fresh download folder to the extension on the page browser', async () => {
    chromeWrites(CSV);

    await run({ role: 'button', name: 'Export', timeoutMs: 30_000, maxBytes: 4_096 });

    const [name, args, timeout, browserId] = queueTask.mock.calls[0] as [
      string,
      Record<string, unknown>,
      number,
      string,
    ];
    expect(name).toBe('browser_download');
    expect(args).toMatchObject({
      pageId: 'page-1',
      uid: 'e290',
      role: 'button',
      name: 'Export',
      timeoutMs: 30_000,
      maxBytes: 4_096,
    });
    expect(dirname(args.downloadPath as string)).toBe(root);
    expect(args).not.toHaveProperty('downloadDirectory');
    expect(timeout).toBeGreaterThan(30_000);
    expect(browserId).toBe('browser-seo');
  });

  it('reports only a sanitized page URL as the source', async () => {
    chromeWrites(CSV);

    const download = parse(await run());

    expect(download.sourceUrl).toBe('https://app.example.com/competitive-analysis/content-gap?target=example.com');
    expect(JSON.stringify(download)).not.toContain('files.example');
  });

  it('refuses a file that Chrome did not name as CSV and removes the folder', async () => {
    chromeWrites(CSV, payload({ suggestedFilename: 'report.html' }));

    const result = await run({ filename: 'report' });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('CSV');
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses a file over the size limit and removes the folder', async () => {
    chromeWrites('x'.repeat(2_000));

    const result = await run({ maxBytes: 1_024 });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('size limit');
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses a symlink in place of the download', async () => {
    const secret = join(root, 'secret.txt');
    await writeFile(secret, 'private');
    queueTask.mockImplementation(async (_tool: string, args: Record<string, unknown>) => {
      await symlink(secret, join(args.downloadPath as string, 'a1b2c3d4-0000-4000-8000-000000000001'));
      return payload();
    });

    const result = await run();

    expect(result.isError).toBe(true);
    expect(await readdir(root)).toEqual(['secret.txt']);
  });

  it('refuses a download identifier that could leave the folder', async () => {
    chromeWrites(CSV, payload({ guid: '../../secret' }));

    const result = await run();

    expect(result.isError).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it('fails when the extension reports no file', async () => {
    queueTask.mockResolvedValue(payload());

    const result = await run();

    expect(result.isError).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it('returns the extension failure and removes the folder', async () => {
    queueTask.mockResolvedValue({
      taskId: 'task-1',
      success: true,
      result: { content: [{ type: 'text', text: 'Element not found' }], isError: true },
    });

    const result = await run();

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Element not found');
    expect(await readdir(root)).toEqual([]);
  });

  it('returns a rejected task as a tool error and removes the folder', async () => {
    queueTask.mockRejectedValue(new Error('Task timed out'));

    const result = await run();

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Task timed out');
    expect(await readdir(root)).toEqual([]);
  });

  it('drops any other file the browser wrote beside the download', async () => {
    queueTask.mockImplementation(async (_tool: string, args: Record<string, unknown>) => {
      await writeFile(join(args.downloadPath as string, 'a1b2c3d4-0000-4000-8000-000000000001'), CSV);
      await writeFile(join(args.downloadPath as string, 'another-guid'), 'extra');
      return payload();
    });

    const download = parse(await run());

    expect(await readdir(dirname(download.path as string))).toEqual([download.filename]);
  });

  it('refuses a relative download folder', async () => {
    const result = await run({ downloadDirectory: 'relative/downloads' });

    expect(result.isError).toBe(true);
    expect(queueTask).not.toHaveBeenCalled();
  });

  it('refuses a download folder that is a symlink', async () => {
    const real = join(root, 'real');
    await mkdir(real);
    const link = join(root, 'link');
    await symlink(real, link);

    const result = await run({ downloadDirectory: link });

    expect(result.isError).toBe(true);
    expect(queueTask).not.toHaveBeenCalled();
  });

  it('uses the request output directory when no folder is given', async () => {
    chromeWrites(CSV);

    const result = await runWithOwner(
      'po-session',
      () => tool.execute({ pageId: 'page-1', uid: 'e290' }),
      undefined,
      root,
    );

    const download = parse(result);
    expect(dirname(dirname(download.path as string))).toBe(join(root, 'browser', 'downloads'));
  });
});
