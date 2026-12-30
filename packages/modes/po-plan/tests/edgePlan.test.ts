import { createHash } from 'node:crypto';

import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Path } from 'effect';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/planFiles', () => import('../src/services/planFiles/index.edge'));
vi.mock('../src/services/planPointer', () => import('../src/services/planPointer/index.edge'));

import { createPlanServerApi, MAX_PLAN_BYTES } from '../src/services/planApi';
import { writeNewPlanFile } from '../src/services/planFiles/index.edge';
import { PlanPointerService } from '../src/services/planPointer/index.edge';
import { routes } from '../src/types/apiRoutes';
const testPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));

/** One durable in-memory file map, retained when the session API is recreated. */
function storage() {
  const files = new Map<string, Uint8Array>();
  const ok = <T>(value: T) => ({ ok: true, value });
  const missing = (file: string) => ({
    ok: false,
    error: new FileError({ code: 'not_found', message: 'not found', path: file }),
  });
  const info = (file: string) => ({ kind: 'file', size: files.get(file)!.length, mtimeMs: 1 });
  const fileSystem = {
    async createDir() {
      return ok(undefined);
    },
    async exists(file: string) {
      return ok(files.has(file));
    },
    async fileInfo(file: string) {
      return files.has(file) ? ok(info(file)) : missing(file);
    },
    async openBinaryReader(file: string) {
      if (!files.has(file)) return missing(file);
      return ok({
        async info() {
          return ok(info(file));
        },
        async read(offset: number, length: number) {
          return ok(files.get(file)!.slice(offset, offset + length));
        },
        async close() {
          return ok(undefined);
        },
      });
    },
    async writeFile(file: string, content: string | Uint8Array) {
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
      if (bytes.length > MAX_PLAN_BYTES) return { ok: false, error: new Error('file too large') };
      files.set(file, bytes);
      return ok(undefined);
    },
    async renameFile(from: string, to: string) {
      files.set(to, files.get(from)!);
      files.delete(from);
      return ok(undefined);
    },
    async remove(file: string) {
      files.delete(file);
      return ok(undefined);
    },
  } as unknown as FileSystem;
  return { fileSystem, files };
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const request = (path: string, body?: unknown) =>
  new Request(
    `http://host${path}`,
    body === undefined
      ? {}
      : {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  );

describe('edge plan storage', () => {
  it('survives API recreation, isolates child-session pointers and rejects stale saves', async () => {
    const { fileSystem } = storage();
    const pointer = new PlanPointerService({ path: testPath, fileSystem });
    const planPath = await writeNewPlanFile(testPath, '/artifacts/s1/plans', 'one.md', '# One\n', fileSystem);
    await pointer.write('s1', { path: planPath, title: 'One', writtenAt: '2026-01-01T00:00:00Z' });
    const start = (sessionId: string) =>
      createPlanServerApi(testPath, fileSystem).start({
        scope: 'session',
        sessionId,
        onNotice: () => undefined,
      });
    const first = start('s1');
    expect(await (await first.fetch(request(routes.current.path))).json()).toMatchObject({
      content: '# One\n',
      hash: hash('# One\n'),
    });
    first.close();
    const next = start('s1');
    const saved = await next.fetch(request(routes.save.path, { content: '# Edited\n', expectedHash: hash('# One\n') }));
    expect(saved.status).toBe(200);
    const stale = await next.fetch(request(routes.save.path, { content: '# Lost\n', expectedHash: hash('# One\n') }));
    expect(stale.status).toBe(409);
    expect(await (await next.fetch(request(routes.current.path))).json()).toMatchObject({ content: '# Edited\n' });
    expect((await start('child').fetch(request(routes.current.path))).status).toBe(404);
    expect(pointer.pathFor('s1')).not.toBe(pointer.pathFor('child'));
    await new PlanPointerService({ path: testPath, fileSystem }).clear('s1');
    expect((await next.fetch(request(routes.current.path))).status).toBe(404);
  });

  it('serializes concurrent saves so only one matching hash can win', async () => {
    const { fileSystem } = storage();
    const planPath = await writeNewPlanFile(testPath, '/plans', 'one.md', '# One', fileSystem);
    await new PlanPointerService({ path: testPath, fileSystem }).write('s1', {
      path: planPath,
      title: 'One',
      writtenAt: 'now',
    });
    const api = createPlanServerApi(testPath, fileSystem).start({
      scope: 'session',
      sessionId: 's1',
      onNotice: () => undefined,
    });
    const statuses = await Promise.all(
      ['# A', '# B'].map(
        async (content) =>
          (await api.fetch(request(routes.save.path, { content, expectedHash: hash('# One') }))).status,
      ),
    );
    expect(statuses.sort((left, right) => left - right)).toEqual([200, 409]);
  });

  it('rejects oversized writes before storage and leaves the old plan intact', async () => {
    const { fileSystem, files } = storage();
    const oversized = 'x'.repeat(MAX_PLAN_BYTES + 1);
    await expect(writeNewPlanFile(testPath, '/plans', 'big.md', oversized, fileSystem)).rejects.toThrow('larger');
    expect(files.size).toBe(0);
    const planPath = await writeNewPlanFile(testPath, '/plans', 'one.md', '# One', fileSystem);
    await expect(writeNewPlanFile(testPath, '/plans', 'one.md', '# Overwrite', fileSystem)).rejects.toThrow(
      'already exists',
    );
    await new PlanPointerService({ path: testPath, fileSystem }).write('s1', {
      path: planPath,
      title: 'One',
      writtenAt: 'now',
    });
    const api = createPlanServerApi(testPath, fileSystem).start({
      scope: 'session',
      sessionId: 's1',
      onNotice: () => undefined,
    });
    expect(
      (await api.fetch(request(routes.save.path, { content: oversized, expectedHash: hash('# One') }))).status,
    ).toBe(413);
    expect(new TextDecoder().decode(files.get(planPath))).toBe('# One');
    expect([...files.keys()].some((file) => file.endsWith('.tmp'))).toBe(false);
  });

  it('treats malformed and oversized pointers as absent', async () => {
    const { fileSystem, files } = storage();
    const pointers = new PlanPointerService({ path: testPath, fileSystem });
    for (const value of [
      '{',
      JSON.stringify({ path: '../escape', title: 'bad', writtenAt: 'now' }),
      'x'.repeat(16385),
    ]) {
      files.set(pointers.pathFor('s1'), new TextEncoder().encode(value));
      expect(await pointers.read('s1')).toBeUndefined();
    }
  });
});
