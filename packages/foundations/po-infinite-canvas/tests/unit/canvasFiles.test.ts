import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SESSION_ARTIFACT_DIR_ENV } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CanvasFileError } from '../../src/dataTypes/CanvasFileError';
import * as node from '../../src/services/canvasFiles';
import { readCanvasFile, saveArtifactPng, sha256Hex, writeCanvasFile } from '../../src/services/canvasFiles';
import * as edge from '../../src/services/canvasFiles/index.edge';
import type { CanvasFileContext } from '../../src/services/canvasFiles/type';

const board = (title = 'Board') => ({
  version: 1,
  title,
  nodes: [
    { id: 'a', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'docs/a.md' } },
    { id: 'n', type: 'note', position: { x: 300, y: 0 }, text: 'Hi' },
  ],
  edges: [{ id: 'e', source: 'a', target: 'n', label: 'Next' }],
});

async function status(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CanvasFileError);
    return (error as CanvasFileError).status;
  }
  throw new Error('expected a refusal');
}

let base: string;
let workspace: string;
let artifacts: string;
let temporary: string;
let context: CanvasFileContext;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'po-canvas-')));
  workspace = path.join(base, 'ws');
  artifacts = path.join(base, 'artifacts', 'session1');
  temporary = path.join(base, 'temp', 'session1');
  await mkdir(workspace);
  await mkdir(temporary, { recursive: true });
  const platform = createNodePlatform();
  context = {
    cwd: workspace,
    path: platform.path,
    fileSystem: platform.env(workspace),
    guardedFiles: platform.guardedFiles,
    sessionId: 'session1',
    environment: {
      [SESSION_ARTIFACT_DIR_ENV]: artifacts,
      [PO_SESSION_TEMP_DIR]: temporary,
    },
  };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe.each([
  ['node', node.createCanvasFile],
  ['edge', edge.createCanvasFile],
])(
  'canvas files with the %s create',
  (_name: string, createCanvasFile: typeof node.createCanvasFile | typeof edge.createCanvasFile) => {
    it('creates, reads and replaces a workspace board with SHA concurrency', async () => {
      const created = await createCanvasFile(context, 'boards/map.canvas.json', board());
      expect(created.path).toBe('boards/map.canvas.json');
      const bytes = await readFile(path.join(workspace, 'boards/map.canvas.json'));
      expect(created.sha256).toBe(sha256Hex(bytes));

      const read = await readCanvasFile(context, 'boards/map.canvas.json');
      expect(read).toMatchObject({ kind: 'workspace', sha256: created.sha256, writable: true, document: board() });

      const written = await writeCanvasFile(context, 'boards/map.canvas.json', board('Second'), created.sha256);
      expect(written.sha256).not.toBe(created.sha256);
      expect((await readCanvasFile(context, 'boards/map.canvas.json')).document.title).toBe('Second');
      expect(await status(writeCanvasFile(context, 'boards/map.canvas.json', board('Stale'), created.sha256))).toBe(
        409,
      );
      expect(await status(createCanvasFile(context, 'boards/map.canvas.json', board()))).toBe(409);
      expect((await readCanvasFile(context, 'boards/map.canvas.json')).document.title).toBe('Second');
    });

    it('creates, reads and replaces an artifact board', async () => {
      const created = await createCanvasFile(context, 'artifact:boards/story.canvas.json', board());
      expect(created.path).toBe('artifact:boards/story.canvas.json');
      expect(JSON.parse(await readFile(path.join(artifacts, 'boards/story.canvas.json'), 'utf8'))).toEqual(board());
      const read = await readCanvasFile(context, 'artifact:boards/story.canvas.json');
      expect(read).toMatchObject({ kind: 'artifact', sha256: created.sha256 });
      const written = await writeCanvasFile(context, 'artifact:boards/story.canvas.json', board('B'), read.sha256);
      expect(await status(writeCanvasFile(context, 'artifact:boards/story.canvas.json', board('C'), read.sha256))).toBe(
        409,
      );
      expect((await readCanvasFile(context, 'artifact:boards/story.canvas.json')).sha256).toBe(written.sha256);
      expect(await status(createCanvasFile(context, 'artifact:boards/story.canvas.json', board()))).toBe(409);
    });

    it('creates, reads and replaces a temporary board with SHA concurrency', async () => {
      const created = await createCanvasFile(context, 'temporary:maps/plan.canvas.json', board());
      expect(created.path).toBe('temporary:maps/plan.canvas.json');
      expect(JSON.parse(await readFile(path.join(temporary, 'maps/plan.canvas.json'), 'utf8'))).toEqual(board());
      const read = await readCanvasFile(context, 'temporary:maps/plan.canvas.json');
      expect(read).toMatchObject({ kind: 'temporary', sha256: created.sha256, writable: true, document: board() });
      const written = await writeCanvasFile(context, 'temporary:maps/plan.canvas.json', board('Revised'), read.sha256);
      expect(
        await status(writeCanvasFile(context, 'temporary:maps/plan.canvas.json', board('Stale'), read.sha256)),
      ).toBe(409);
      expect((await readCanvasFile(context, 'temporary:maps/plan.canvas.json')).sha256).toBe(written.sha256);
      expect(await status(createCanvasFile(context, 'temporary:maps/plan.canvas.json', board()))).toBe(409);
    });

    it('refuses names without .canvas.json, traversal, absolute paths and invalid boards', async () => {
      expect(await status(createCanvasFile(context, 'notes.json', board()))).toBe(400);
      expect(await status(createCanvasFile(context, '.canvas.json', board()))).toBe(400);
      expect(await status(createCanvasFile(context, '../outside.canvas.json', board()))).toBe(403);
      expect(await status(createCanvasFile(context, `${base}/abs.canvas.json`, board()))).toBe(403);
      expect(await status(createCanvasFile(context, 'artifact:../x.canvas.json', board()))).toBe(403);
      expect(await status(createCanvasFile(context, 'a\\b.canvas.json', board()))).toBe(400);
      expect(await status(createCanvasFile(context, 'file:x.canvas.json', board()))).toBe(400);
      expect(await status(createCanvasFile(context, '@space:personal/x.canvas.json', board()))).toBe(400);
      expect(await status(createCanvasFile(context, 'artifact:@artifact:x.canvas.json', board()))).toBe(400);
      await expect(readFile(path.join(workspace, '@space:personal', 'x.canvas.json'))).rejects.toThrow();
      expect(await status(createCanvasFile(context, 'ok.canvas.json', { version: 2 }))).toBe(400);
      expect(
        await status(createCanvasFile({ ...context, sessionId: undefined }, 'artifact:a.canvas.json', board())),
      ).toBe(400);
      expect(await status(createCanvasFile(context, 'temporary:../escape.canvas.json', board()))).toBe(403);
      expect(await status(createCanvasFile({ ...context, environment: {} }, 'temporary:a.canvas.json', board()))).toBe(
        400,
      );
      expect(
        await status(
          createCanvasFile(
            { ...context, environment: { [PO_SESSION_TEMP_DIR]: 'relative/temp' } },
            'temporary:a.canvas.json',
            board(),
          ),
        ),
      ).toBe(400);
      expect(
        await status(
          createCanvasFile(
            { ...context, environment: { [PO_SESSION_TEMP_DIR]: path.join(base, 'missing-temp') } },
            'temporary:a.canvas.json',
            board(),
          ),
        ),
      ).toBe(404);
      const notADir = path.join(base, 'temp-file');
      await writeFile(notADir, 'not a dir');
      expect(
        await status(
          createCanvasFile(
            { ...context, environment: { [PO_SESSION_TEMP_DIR]: notADir } },
            'temporary:a.canvas.json',
            board(),
          ),
        ),
      ).toBe(403);
    });

    it('refuses to create through a symlinked folder', async () => {
      const outside = path.join(base, 'outside');
      await mkdir(outside);
      await symlink(outside, path.join(workspace, 'linked'));
      expect(await status(createCanvasFile(context, 'linked/a.canvas.json', board()))).toBe(403);
      await expect(readFile(path.join(outside, 'a.canvas.json'))).rejects.toThrow();
    });
  },
);

describe('canvas file reads and replaces', () => {
  it('refuses non-.canvas.json reads and writes', async () => {
    await writeFile(path.join(workspace, 'a.json'), JSON.stringify(board()));
    expect(await status(readCanvasFile(context, 'a.json'))).toBe(400);
    expect(await status(writeCanvasFile(context, 'a.json', board(), 'a'.repeat(64)))).toBe(400);
  });

  it('refuses symlinked boards in the workspace and the artifact folder', async () => {
    const created = await node.createCanvasFile(context, 'real.canvas.json', board());
    await symlink(path.join(workspace, 'real.canvas.json'), path.join(workspace, 'link.canvas.json'));
    expect(await status(readCanvasFile(context, 'link.canvas.json'))).toBe(403);
    expect(await status(writeCanvasFile(context, 'link.canvas.json', board('X'), created.sha256))).toBe(403);

    await mkdir(artifacts, { recursive: true });
    await symlink(path.join(workspace, 'real.canvas.json'), path.join(artifacts, 'link.canvas.json'));
    expect(await status(readCanvasFile(context, 'artifact:link.canvas.json'))).toBe(403);
    expect(await status(writeCanvasFile(context, 'artifact:link.canvas.json', board('X'), created.sha256))).toBe(403);

    const outside = path.join(base, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'o.canvas.json'), JSON.stringify(board()));
    await symlink(outside, path.join(workspace, 'dir'));
    expect(await status(readCanvasFile(context, 'dir/o.canvas.json'))).toBe(403);
  });

  it('answers 404 for a missing board, 413 for an oversized one and 400 for invalid content', async () => {
    expect(await status(readCanvasFile(context, 'missing.canvas.json'))).toBe(404);
    expect(await status(writeCanvasFile(context, 'missing.canvas.json', board(), 'a'.repeat(64)))).toBe(404);
    await writeFile(path.join(workspace, 'big.canvas.json'), ' '.repeat(1024 * 1024 + 1));
    expect(await status(readCanvasFile(context, 'big.canvas.json'))).toBe(413);
    await writeFile(path.join(workspace, 'bad.canvas.json'), '{"version":1');
    expect(await status(readCanvasFile(context, 'bad.canvas.json'))).toBe(400);
    expect(await status(writeCanvasFile(context, 'bad.canvas.json', board(), 'nope'))).toBe(400);
  });

  it('refuses the private workflow artifact area exactly as Author reads do', async () => {
    expect(await status(node.createCanvasFile(context, 'artifact:workflow/run/a.canvas.json', board()))).toBe(403);
    expect(await status(edge.createCanvasFile(context, 'artifact:workflow/run/a.canvas.json', board()))).toBe(403);
    // po-artifact now passes the path from the artifact root (`workflow/run/...`); accept either spelling.
    const visible = { ...context, workflowVisible: (relative: string) => relative.endsWith('run/a.canvas.json') };
    const created = await node.createCanvasFile(visible, 'artifact:workflow/run/a.canvas.json', board());
    expect((await readCanvasFile(visible, 'artifact:workflow/run/a.canvas.json')).sha256).toBe(created.sha256);
    expect(await status(readCanvasFile(context, 'artifact:workflow/run/a.canvas.json'))).toBe(403);
    expect(
      await status(writeCanvasFile(context, 'artifact:workflow/run/a.canvas.json', board('X'), created.sha256)),
    ).toBe(403);
    await writeCanvasFile(visible, 'artifact:workflow/run/a.canvas.json', board('X'), created.sha256);
  });

  it('keeps workspace spellings out of an artifact folder inside the working directory', async () => {
    const inner = path.join(workspace, '.artifacts', 'session1');
    const nested = { ...context, environment: { [SESSION_ARTIFACT_DIR_ENV]: inner } };
    await node.createCanvasFile(nested, 'artifact:a.canvas.json', board());
    expect(await status(readCanvasFile(nested, '.artifacts/session1/a.canvas.json'))).toBe(403);
    expect((await readCanvasFile(nested, 'artifact:a.canvas.json')).kind).toBe('artifact');
  });

  it('refuses symlinked, directory, and oversized temporary boards and keeps workspace spellings out of temporary dir', async () => {
    const created = await node.createCanvasFile(context, 'real.canvas.json', board());
    await symlink(path.join(workspace, 'real.canvas.json'), path.join(temporary, 'link.canvas.json'));
    expect(await status(readCanvasFile(context, 'temporary:link.canvas.json'))).toBe(403);
    expect(await status(writeCanvasFile(context, 'temporary:link.canvas.json', board('X'), created.sha256))).toBe(403);

    await mkdir(path.join(temporary, 'dir.canvas.json'));
    expect(await status(readCanvasFile(context, 'temporary:dir.canvas.json'))).toBe(404);

    await writeFile(path.join(temporary, 'big.canvas.json'), ' '.repeat(1024 * 1024 + 1));
    expect(await status(readCanvasFile(context, 'temporary:big.canvas.json'))).toBe(413);

    const innerTemp = path.join(workspace, '.temp', 'session1');
    await mkdir(innerTemp, { recursive: true });
    const nested = { ...context, environment: { ...context.environment, [PO_SESSION_TEMP_DIR]: innerTemp } };
    await node.createCanvasFile(nested, 'temporary:a.canvas.json', board());
    expect(await status(readCanvasFile(nested, '.temp/session1/a.canvas.json'))).toBe(403);
    expect((await readCanvasFile(nested, 'temporary:a.canvas.json')).kind).toBe('temporary');
  });

  it('saves PNG exports at temporary:<path>.png and respects overwrite', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    await expect(saveArtifactPng(context, 'temporary:shots/map.png', png, false)).resolves.toMatchObject({
      path: 'temporary:shots/map.png',
    });
    expect(await readFile(path.join(temporary, 'shots/map.png'))).toEqual(Buffer.from(png));
    expect(await status(saveArtifactPng(context, 'temporary:shots/map.png', png, false))).toBe(409);
    const updated = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]);
    await expect(saveArtifactPng(context, 'temporary:shots/map.png', updated, true)).resolves.toMatchObject({
      path: 'temporary:shots/map.png',
    });
    expect(await readFile(path.join(temporary, 'shots/map.png'))).toEqual(Buffer.from(updated));
    expect(await status(saveArtifactPng(context, 'workspace.png', png, false))).toBe(400);
  });
});
