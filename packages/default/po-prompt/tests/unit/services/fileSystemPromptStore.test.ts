import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Path } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createFileSystemSavedPromptStore,
  hostPromptStore,
  promptsDirectory,
} from '../../../src/services/fileSystemPromptStore';

type Outcome = { ok: true; value: unknown } | { ok: false; error: FileError };
type Handlers = Partial<Record<'listDir' | 'readTextFile' | 'openBinaryReader' | 'remove', (path: string) => Outcome>>;

const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
const DIRECTORY = '/agent/prompts';
const ok = (value?: unknown): Outcome => ({ ok: true, value });
const fail = (code: FileError['code']): Outcome => ({
  ok: false,
  error: new FileError({ code, message: `${code} for the test` }),
});
const entry = (name: string) => ({ name, path: `${DIRECTORY}/${name}`, kind: 'file' as const, size: 0, mtimeMs: 0 });
const template = (text: string) => `---\ndescription: "${text}"\n---\n${text}\n`;

/** Answers only the calls the store is expected to make; any other call is a test bug and throws. */
function filesystem(handlers: Handlers): FileSystem {
  return Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [name, async (path: string) => handler(path)]),
  ) as unknown as FileSystem;
}

function storeOver(handlers: Handlers) {
  return createFileSystemSavedPromptStore({ path, fs: filesystem(handlers), directory: DIRECTORY });
}

it('checks the filesystem grant on every operation and drops stale cached listings on replacement', async () => {
  let current: FileSystem | undefined = filesystem({ listDir: () => ok([]) });
  const store = hostPromptStore(
    { context: { environment: {}, homeDirectory: '/home' } } as Parameters<typeof hostPromptStore>[0],
    () => {
      if (!current) throw new Error('withdrawn');
      return current;
    },
    path,
  );
  await expect(store.list()).resolves.toEqual([]);
  current = undefined;
  await expect(store.list()).rejects.toThrow('withdrawn');
  current = filesystem({ listDir: () => ok([entry('new.md')]), readTextFile: () => ok(template('new')) });
  await expect(store.list()).resolves.toHaveLength(1);
});

describe('the prompts directory', () => {
  const previous = process.env.PI_CODING_AGENT_DIR;

  afterEach(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  it('follows the override the host admitted', () => {
    expect(promptsDirectory({ PI_CODING_AGENT_DIR: '/custom/agent' }, '/home/po', path)).toBe('/custom/agent/prompts');
  });

  it('falls back to the agent directory under the admitted home', () => {
    expect(promptsDirectory({}, '/home/po', path)).toBe('/home/po/.po/agent/prompts');
  });

  it('never reads the process environment', () => {
    process.env.PI_CODING_AGENT_DIR = '/decoy/agent';

    expect(promptsDirectory({}, '/home/po', path)).toBe('/home/po/.po/agent/prompts');
  });
});

describe('listing saved prompts', () => {
  it('reports no prompts before the directory exists', async () => {
    await expect(storeOver({ listDir: () => fail('not_found') }).list()).resolves.toEqual([]);
  });

  it('reports a directory it cannot read instead of an empty library', async () => {
    await expect(storeOver({ listDir: () => fail('permission_denied') }).list()).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });

  it('lists templates by name and leaves other files out', async () => {
    const store = storeOver({
      listDir: () => ok([entry('ship.md'), entry('notes.txt'), entry('audit.md')]),
      readTextFile: (path) => ok(template(path.endsWith('ship.md') ? 'Ship it' : 'Audit it')),
    });

    await expect(store.list()).resolves.toEqual([
      { name: 'audit', description: 'Audit it', text: 'Audit it' },
      { name: 'ship', description: 'Ship it', text: 'Ship it' },
    ]);
  });

  it('skips a template that vanished or became a directory after the listing', async () => {
    const store = storeOver({
      listDir: () => ok([entry('gone.md'), entry('folder.md'), entry('kept.md')]),
      readTextFile: (path) =>
        path.endsWith('gone.md')
          ? fail('not_found')
          : path.endsWith('folder.md')
            ? fail('is_directory')
            : ok(template('Kept')),
    });

    await expect(store.list()).resolves.toEqual([{ name: 'kept', description: 'Kept', text: 'Kept' }]);
  });

  it('reports a template it cannot read instead of dropping it', async () => {
    const store = storeOver({
      listDir: () => ok([entry('locked.md')]),
      readTextFile: () => fail('permission_denied'),
    });

    await expect(store.list()).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('caches parsed prompts by filename, mtimeMs, and size across unchanged, edited, renamed, and deleted entries', async () => {
    let entries = [{ ...entry('ship.md'), mtimeMs: 10, size: 20 }];
    let body = 'v1';
    let reads = 0;
    const store = storeOver({
      listDir: () => ok(entries),
      readTextFile: () => {
        reads += 1;
        return ok(template(body));
      },
      remove: () => ok(),
    });

    await expect(store.list()).resolves.toEqual([{ name: 'ship', description: 'v1', text: 'v1' }]);
    expect(reads).toBe(1);

    // Unchanged mtimeMs + size hits cache with zero extra reads.
    await expect(store.list()).resolves.toEqual([{ name: 'ship', description: 'v1', text: 'v1' }]);
    expect(reads).toBe(1);

    // Edited mtimeMs misses cache and re-parses.
    entries = [{ ...entry('ship.md'), mtimeMs: 20, size: 20 }];
    body = 'v2';
    await expect(store.list()).resolves.toEqual([{ name: 'ship', description: 'v2', text: 'v2' }]);
    expect(reads).toBe(2);

    // Explicit remove invalidates cache even if metadata were unchanged.
    await store.remove('ship');
    body = 'v3';
    await expect(store.list()).resolves.toEqual([{ name: 'ship', description: 'v3', text: 'v3' }]);
    expect(reads).toBe(3);

    // Renamed/deleted file is evicted.
    entries = [{ ...entry('launch.md'), mtimeMs: 30, size: 20 }];
    body = 'renamed';
    await expect(store.list()).resolves.toEqual([{ name: 'launch', description: 'renamed', text: 'renamed' }]);
    expect(reads).toBe(4);
  });
});

describe('checking for a saved prompt', () => {
  it('answers true for a readable template and releases it', async () => {
    let closed = 0;
    const store = storeOver({ openBinaryReader: () => ok({ close: async () => void (closed += 1) }) });

    await expect(store.has('review')).resolves.toBe(true);
    expect(closed).toBe(1);
  });

  it.each(['not_found', 'is_directory', 'invalid'] as const)('answers false when the template is %s', async (code) => {
    await expect(storeOver({ openBinaryReader: () => fail(code) }).has('review')).resolves.toBe(false);
  });

  it('reports a template it cannot inspect', async () => {
    await expect(storeOver({ openBinaryReader: () => fail('permission_denied') }).has('review')).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });
});

describe('removing a saved prompt', () => {
  it('answers true when the template was deleted', async () => {
    await expect(storeOver({ remove: () => ok() }).remove('review')).resolves.toBe(true);
  });

  it('answers false when there was none to delete', async () => {
    await expect(storeOver({ remove: () => fail('not_found') }).remove('review')).resolves.toBe(false);
  });

  it('reports a template it cannot delete', async () => {
    await expect(storeOver({ remove: () => fail('permission_denied') }).remove('review')).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });
});

it('bounds outstanding template reads and reuses unchanged prompts', async () => {
  let active = 0,
    peak = 0,
    reads = 0;
  const wait = async () => {
    reads++;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
  };
  const entries = Array.from({ length: 24 }, (_, i) => entry('prompt' + i + '.md'));
  const fs = filesystem({ listDir: () => ok(entries) });
  fs.readTextFile = async () => {
    await wait();
    return { ok: true, value: template('Body') };
  };
  const samples: number[] = [];
  const heap = process.memoryUsage().heapUsed;
  for (let i = 0; i < 20; i++) {
    const store = createFileSystemSavedPromptStore({ path, fs, directory: DIRECTORY });
    const start = performance.now();
    const result = await store.list();
    samples.push(performance.now() - start);
    expect(result).toHaveLength(24);
    expect(await store.list()).toEqual(result);
  }
  samples.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      median: samples[10],
      p95: samples[18],
      reads,
      peak,
      active,
      heapDelta: process.memoryUsage().heapUsed - heap,
    }),
  );
  expect(reads).toBe(480);
  expect(active).toBe(0);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
});
