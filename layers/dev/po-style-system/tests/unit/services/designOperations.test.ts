import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { main } from '../../../src/bin/cli';
import { createDesignCheckFiles, createDesignOperations } from '../../../src/services/designOperations';
import type { DesignOperationsOptions } from '../../../src/services/designOperations/type';
import { createStoryPreviewFiles } from '../../../src/services/storyPreview';
import { nodeDesignOperationFiles } from '../../helpers/nodeHost';

const signal = new AbortController().signal;
let root: string;
let outside: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-design-operations-')));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-design-other-')));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src/Button.stories.tsx'), 'export default {}; export const Playground = {};');
  await fs.writeFile(path.join(root, 'styles.css'), ':root { --po-bg: #fff; }');
  await fs.writeFile(
    path.join(root, 'target.json'),
    JSON.stringify({
      version: 1,
      appPath: '.',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Playground',
      sourceRoots: ['src'],
      styleFiles: ['styles.css'],
      managedTokens: ['--po-bg'],
    }),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

function fixture(overrides: Partial<DesignOperationsOptions> = {}) {
  const previews = {
    metadata: vi.fn(async () => ({
      storyPath: 'src/Button.stories.tsx',
      appPath: '.',
      projectResolution: 'explicit' as const,
      exports: [{ exportName: 'Playground' }],
    })),
    build: vi.fn(async () => ({
      handle: 'build-handle',
      html: '<html>Story</html>',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Playground',
      sourceSha256: 'digest',
    })),
    dispose: vi.fn(async () => true),
  };
  return {
    previews,
    operations: createDesignOperations({
      files: nodeDesignOperationFiles,
      path,
      workspaceRoot: root,
      cwd: root,
      previews,
      ...overrides,
    }),
  };
}

describe('shared design operations', () => {
  it('waits for the preview handle and releases it if the mounted caller aborts during acquisition', async () => {
    const caller = new AbortController();
    const { operations, previews } = fixture({
      invocation: {
        runExit(program, options) {
          expect(options?.signal).toBe(caller.signal);
          return Effect.runPromiseExit(program, { signal: caller.signal });
        },
      },
    });
    const build = previews.build.getMockImplementation()!;
    previews.build.mockImplementationOnce(async () => {
      caller.abort(new Error('preview cancelled'));
      return build();
    });
    await expect(
      operations.preview(
        { appPath: '.', storyPath: 'src/Button.stories.tsx', storyExport: 'Playground' },
        caller.signal,
      ),
    ).rejects.toThrow('preview cancelled');
    expect(previews.dispose).toHaveBeenCalledExactlyOnceWith('build-handle');
  });

  it('returns check/verify outcomes, writes reports, and detects later source changes', async () => {
    const { operations } = fixture();
    const report = await operations.check({ targetPath: 'target.json', reportPath: 'reports/check.json' }, signal);
    expect(report.status).toBe('ready');
    expect(JSON.parse(await fs.readFile(path.join(root, 'reports/check.json'), 'utf8'))).toEqual(report);
    await expect(operations.verify({ reportPath: 'reports/check.json' }, signal)).resolves.toMatchObject({
      current: true,
    });
    await fs.appendFile(path.join(root, 'styles.css'), '\n/* changed */');
    await expect(operations.verify({ reportPath: 'reports/check.json' }, signal)).resolves.toMatchObject({
      current: false,
      stalePaths: expect.arrayContaining(['styles.css']),
    });
  });

  it('keeps incomplete checks as structured results', async () => {
    await fs.writeFile(
      path.join(root, 'target.json'),
      JSON.stringify({ version: 1, appPath: '.', storyPath: 'src/Button.stories.tsx', storyExport: 'Playground' }),
    );
    await expect(fixture().operations.check({ targetPath: 'target.json' }, signal)).resolves.toMatchObject({
      status: 'incomplete',
    });
  });

  it('normalizes metadata paths and releases HTML builds before returning', async () => {
    const { operations, previews } = fixture();
    await operations.metadata({ storyPath: 'src/Button.stories.tsx', appPath: '.' }, signal);
    expect(previews.metadata).toHaveBeenCalledWith({
      storyPath: path.join(root, 'src/Button.stories.tsx'),
      appPath: root,
    });
    await expect(
      operations.preview({ appPath: '.', storyPath: 'src/Button.stories.tsx', storyExport: 'Playground' }, signal),
    ).resolves.toMatchObject({ html: '<html>Story</html>', sourceSha256: 'digest' });
    expect(previews.dispose).toHaveBeenCalledWith('build-handle');
  });

  it('passes the scheme the person sees to a preview that names no theme', async () => {
    const { operations, previews } = fixture({ colorScheme: () => 'dark' });
    const input = { appPath: '.', storyPath: 'src/Button.stories.tsx', storyExport: 'Playground' };
    await operations.preview(input, signal);
    await operations.preview({ ...input, theme: 'po-one-light' }, signal);
    expect(previews.build).toHaveBeenNthCalledWith(1, expect.objectContaining({ defaultColorScheme: 'dark' }), signal);
    expect(previews.build).toHaveBeenNthCalledWith(
      2,
      expect.not.objectContaining({ defaultColorScheme: 'dark' }),
      signal,
    );
  });
  it('writes HTML without retaining it in output results and cleans up after write failures', async () => {
    const { operations, previews } = fixture();
    const input = {
      appPath: '.',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Playground',
      outputPath: 'previews/button.html',
    };
    const result = await operations.preview(input, signal);
    expect(result).toMatchObject({ outputPath: 'previews/button.html' });
    expect(result.html).toBeUndefined();
    expect(await fs.readFile(path.join(root, 'previews/button.html'), 'utf8')).toBe('<html>Story</html>');
    const broken = fixture({
      files: {
        ...nodeDesignOperationFiles,
        writeFile: async () => {
          throw new Error('disk full');
        },
      },
    });
    await expect(broken.operations.preview(input, signal)).rejects.toThrow('disk full');
    expect(broken.previews.dispose).toHaveBeenCalledWith('build-handle');
    expect(previews.dispose).toHaveBeenCalledOnce();
  });

  it('releases an in-flight preview handle after cancellation and never writes output', async () => {
    const controller = new AbortController();
    const { operations, previews } = fixture();
    previews.build.mockImplementation(async () => {
      controller.abort(new Error('Stopped'));
      return {
        handle: 'build-handle',
        html: '<html />',
        storyPath: 'src/Button.stories.tsx',
        storyExport: 'Playground',
        sourceSha256: 'digest',
      };
    });
    await expect(
      operations.preview(
        { appPath: '.', storyPath: 'src/Button.stories.tsx', storyExport: 'Playground', outputPath: 'stopped.html' },
        controller.signal,
      ),
    ).rejects.toThrow('Stopped');
    expect(previews.dispose).toHaveBeenCalledOnce();
    await expect(fs.stat(path.join(root, 'stopped.html'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects absolute, traversal and symlink escapes, including new output parents', async () => {
    await fs.symlink(outside, path.join(root, 'escape'));
    await fs.writeFile(path.join(outside, 'secret.json'), '{}');
    const { operations, previews } = fixture();
    await expect(operations.verify({ reportPath: path.join(outside, 'secret.json') }, signal)).rejects.toThrow(
      'inside the workspace',
    );
    await expect(operations.verify({ reportPath: '../secret.json' }, signal)).rejects.toThrow('inside the workspace');
    await expect(operations.verify({ reportPath: 'escape/secret.json' }, signal)).rejects.toThrow(
      'inside the workspace',
    );
    await expect(
      operations.check({ targetPath: 'target.json', reportPath: 'escape/new/report.json' }, signal),
    ).rejects.toThrow('inside the workspace');
    await expect(
      operations.preview(
        { appPath: '.', storyPath: 'src/Button.stories.tsx', storyExport: 'Playground', outputPath: '.' },
        signal,
      ),
    ).rejects.toThrow('regular output file');
    expect(previews.build).not.toHaveBeenCalled();
  });

  it('keeps standalone metadata/check/verify CLI JSON and exit codes compatible', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await main(['metadata', '--workspace', root, '--story-path', 'src/Button.stories.tsx'])).toBe(0);
    const metadata = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(metadata).toMatchObject({ storyPath: 'src/Button.stories.tsx', exports: [{ exportName: 'Playground' }] });
    output.mockClear();
    expect(await main(['check', '--workspace', root, '--target', 'target.json', '--report', 'cli-report.json'])).toBe(
      0,
    );
    const report = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(report.status).toBe('ready');
    output.mockClear();
    expect(await main(['verify', '--workspace', root, '--report', 'cli-report.json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({ current: true, report });
  });

  it.each([
    {
      name: 'design checks',
      createFiles: (platform: FileSystem, abortSignal: AbortSignal) => createDesignCheckFiles(platform, abortSignal),
    },
    {
      name: 'story previews',
      createFiles: (platform: FileSystem, abortSignal: AbortSignal) =>
        createStoryPreviewFiles(platform, path, abortSignal),
    },
  ])('uses bounded no-follow platform reads and closes $name handles', async ({ createFiles }) => {
    const reader = {
      info: vi.fn(async () => ({ ok: true, value: { size: 2, mtimeMs: 1 } })),
      read: vi.fn(async () => ({ ok: true, value: new TextEncoder().encode('{}') })),
      close: vi.fn(async () => {}),
    };
    const platform = { openBinaryReader: vi.fn(async () => ({ ok: true, value: reader })) } as unknown as FileSystem;
    const files = createFiles(platform, signal);
    expect(await files.readFile('/repo/target.json', 'utf8')).toBe('{}');
    expect(platform.openBinaryReader).toHaveBeenCalledWith('/repo/target.json', { noFollow: true }, expect.anything());
    expect(reader.read).toHaveBeenCalledWith(0, 3, expect.anything());
    expect(reader.close).toHaveBeenCalledOnce();
    reader.info.mockResolvedValue({ ok: true, value: { size: 33 * 1024 * 1024, mtimeMs: 1 } });
    await expect(files.readFile('/repo/large.json')).rejects.toThrow('byte limit');
    expect(reader.close).toHaveBeenCalledTimes(2);
  });
});
