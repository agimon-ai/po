import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isAllowedTemporaryCanvasPath, isAllowedTempPath } from '../../../src/services/planTempBoundary';
const testPath = createNodePlatform().path;

let base: string;
let cwd: string;
let tempDir: string;
let outside: string;
let fileSystem: ReturnType<ReturnType<typeof createNodePlatform>['env']>;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'po-plan-temp-boundary-')));
  cwd = path.join(base, 'workspace');
  tempDir = path.join(base, 'temp', 'session-1');
  outside = path.join(base, 'outside');
  await mkdir(cwd, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  fileSystem = createNodePlatform().env(cwd);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('isAllowedTempPath', () => {
  it('allows new, nested, existing, and dot-prefixed files strictly inside tempDir', async () => {
    const opts = { path: testPath, cwd, tempDir, fileSystem };
    expect(await isAllowedTempPath(path.join(tempDir, 'notes.md'), opts)).toBe(true);
    expect(await isAllowedTempPath(path.join(tempDir, 'nested', 'deep', 'draft.md'), opts)).toBe(true);
    expect(await isAllowedTempPath(path.join(tempDir, '..notes.md'), opts)).toBe(true);
    const existing = path.join(tempDir, 'existing.md');
    await writeFile(existing, 'hello');
    expect(await isAllowedTempPath(existing, opts)).toBe(true);
    // Relative path from cwd that resolves cleanly inside tempDir is allowed.
    expect(await isAllowedTempPath(path.relative(cwd, path.join(tempDir, 'rel.md')), opts)).toBe(true);
  });

  it('handles uncanonical tempDir alias prefixes (such as macOS /var -> /private/var)', async () => {
    const alias = path.join(base, 'temp-alias');
    await symlink(tempDir, alias);
    const opts = { path: testPath, cwd, tempDir: alias, fileSystem };
    expect(await isAllowedTempPath(path.join(alias, 'sub', 'a.md'), opts)).toBe(true);
    expect(await isAllowedTempPath(path.join(tempDir, 'sub', 'a.md'), opts)).toBe(true);
    expect(await isAllowedTempPath(path.join(alias, '..', 'outside', 'a.md'), opts)).toBe(false);
  });

  it('rejects tempDir root unless allowRoot is true', async () => {
    const opts = { path: testPath, cwd, tempDir, fileSystem };
    expect(await isAllowedTempPath(tempDir, opts)).toBe(false);
    expect(await isAllowedTempPath(tempDir, { ...opts, allowRoot: true })).toBe(true);
  });

  it('fails closed on workspace paths, sibling prefixes, traversal, and missing runtime context', async () => {
    const opts = { path: testPath, cwd, tempDir, fileSystem };
    expect(await isAllowedTempPath('README.md', opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(cwd, 'src/index.ts'), opts)).toBe(false);
    expect(await isAllowedTempPath(`${tempDir}-other/escape.md`, opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(tempDir, '..', 'outside', 'escape.md'), opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(tempDir, 'a.md'), { path: testPath, cwd: '', tempDir, fileSystem })).toBe(
      false,
    );
    expect(
      await isAllowedTempPath(path.join(tempDir, 'a.md'), { path: testPath, cwd: 'relative', tempDir, fileSystem }),
    ).toBe(false);
    expect(
      await isAllowedTempPath(path.join(tempDir, 'a.md'), { path: testPath, cwd, tempDir: undefined, fileSystem }),
    ).toBe(false);
    expect(
      await isAllowedTempPath(path.join(tempDir, 'a.md'), { path: testPath, cwd, tempDir: 'relative', fileSystem }),
    ).toBe(false);
    expect(
      await isAllowedTempPath(path.join(tempDir, 'a.md'), { path: testPath, cwd, tempDir, fileSystem: undefined }),
    ).toBe(false);
    expect(
      await isAllowedTempPath(path.join(base, 'missing-temp', 'a.md'), {
        path: testPath,
        cwd,
        tempDir: path.join(base, 'missing-temp'),
        fileSystem,
      }),
    ).toBe(false);
    const notADir = path.join(base, 'temp-is-file');
    await writeFile(notADir, 'nope');
    expect(
      await isAllowedTempPath(path.join(notADir, 'a.md'), { path: testPath, cwd, tempDir: notADir, fileSystem }),
    ).toBe(false);
  });

  it('rejects Pi parser-differential inputs and observed placeholders', async () => {
    const opts = { path: testPath, cwd, tempDir, fileSystem };
    const valid = path.join(tempDir, 'notes.md');
    expect(await isAllowedTempPath(`@${valid}`, opts)).toBe(false);
    expect(await isAllowedTempPath('~/notes.md', opts)).toBe(false);
    expect(await isAllowedTempPath(`file://${valid}`, opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(tempDir, 'a\u00A0b.md'), opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(tempDir, 'a\u3000b.md'), opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(tempDir, 'a\0b.md'), opts)).toBe(false);
    expect(await isAllowedTempPath('[operation:limit]', opts)).toBe(false);
    expect(await isAllowedTempPath('', opts)).toBe(false);
    expect(await isAllowedTempPath(123, opts)).toBe(false);
  });

  it('rejects live file symlinks, live directory symlinks, and dangling symlinks inside tempDir', async () => {
    const opts = { path: testPath, cwd, tempDir, fileSystem };
    const outsideFile = path.join(outside, 'secret.txt');
    await writeFile(outsideFile, 'secret');
    await symlink(outsideFile, path.join(tempDir, 'live-file.md'));
    await symlink(outside, path.join(tempDir, 'live-dir'));
    await symlink(path.join(outside, 'future-file.txt'), path.join(tempDir, 'dangling.md'));

    expect(await isAllowedTempPath(path.join(tempDir, 'live-file.md'), opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(tempDir, 'live-dir', 'new.md'), opts)).toBe(false);
    expect(await isAllowedTempPath(path.join(tempDir, 'dangling.md'), opts)).toBe(false);
  });
});

describe('isAllowedTemporaryCanvasPath', () => {
  it('admits valid temporary: board and png paths and rejects escapes or wrong prefixes', async () => {
    const opts = { path: testPath, cwd, tempDir, fileSystem };
    expect(await isAllowedTemporaryCanvasPath('temporary:plan.canvas.json', '.canvas.json', opts)).toBe(true);
    expect(await isAllowedTemporaryCanvasPath('temporary:maps/arch.canvas.json', '.canvas.json', opts)).toBe(true);
    expect(await isAllowedTemporaryCanvasPath('temporary:shots/arch.png', '.png', opts)).toBe(true);

    expect(await isAllowedTemporaryCanvasPath('artifact:maps/arch.canvas.json', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('maps/arch.canvas.json', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('temporary:../escape.canvas.json', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('temporary:.canvas.json', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('temporary:notes.md', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('temporary:a\\b.canvas.json', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('temporary:@artifact:a.canvas.json', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('[operation:limit]', '.png', opts)).toBe(false);

    await symlink(outside, path.join(tempDir, 'linked'));
    expect(await isAllowedTemporaryCanvasPath('temporary:linked/a.canvas.json', '.canvas.json', opts)).toBe(false);
    expect(await isAllowedTemporaryCanvasPath('temporary:linked/a.png', '.png', opts)).toBe(false);
  });
});
