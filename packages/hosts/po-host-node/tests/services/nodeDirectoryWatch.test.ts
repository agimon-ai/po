import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  type DirectoryChange,
  createNodePhysicalWatchRegistry,
  type DirectoryWatch,
} from '../../src/services/nodeDirectoryWatch';

let registry = createNodePhysicalWatchRegistry();
const nodeDirectoryWatch: DirectoryWatch = (directory, options) => registry.directoryWatch(directory, options);

const directories: string[] = [];
afterEach(async () => {
  await registry.shutdown();
  registry = createNodePhysicalWatchRegistry();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'po-directory-watch-')));
  directories.push(directory);
  return directory;
}

/** Writes until the watch reports `expected`: a native watch goes live a moment after it is opened. */
async function reported(events: AsyncIterable<DirectoryChange>, file: string, expected: string): Promise<void> {
  let writes = 0;
  const writer = setInterval(() => void writeFile(file, String(writes++)).catch(() => undefined), 50);
  try {
    for await (const { filename } of events) if (filename === expected) return;
  } finally {
    clearInterval(writer);
  }
}

describe('nodeDirectoryWatch', () => {
  it('reports nested changes by path relative to the directory', async () => {
    const directory = await temporaryDirectory();
    await mkdir(join(directory, 'nested'));
    const lifetime = new AbortController();
    const events = nodeDirectoryWatch(directory, { recursive: true, signal: lifetime.signal });
    await reported(events, join(directory, 'nested', 'file.txt'), join('nested', 'file.txt'));
  });

  it('keeps other watches running when one ends', async () => {
    const [ended, kept] = [await temporaryDirectory(), await temporaryDirectory()];
    const lifetime = new AbortController();
    const first = nodeDirectoryWatch(ended, { signal: lifetime.signal })[Symbol.asyncIterator]().next();
    const second = reported(
      nodeDirectoryWatch(kept, { signal: new AbortController().signal }),
      join(kept, 'file.txt'),
      'file.txt',
    );
    lifetime.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await second;
  });

  it('rejects with the native error code when the directory is missing', async () => {
    const missing = join(await temporaryDirectory(), 'missing');
    const events = nodeDirectoryWatch(missing, { signal: new AbortController().signal });
    await expect(events[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.runIf(process.platform === 'darwin')('opens no file event handle on the calling thread', async () => {
    const directory = await temporaryDirectory();
    const lifetime = new AbortController();
    const events = nodeDirectoryWatch(directory, { recursive: true, signal: lifetime.signal });
    // macOS may first report the directory's own creation, so read until the watch ends.
    const ended = (async () => {
      for await (const _change of events) {
        // Drain until aborted.
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(process.getActiveResourcesInfo()).not.toContain('FSEventWrap');
    lifetime.abort();
    await expect(ended).rejects.toMatchObject({ name: 'AbortError' });
  });
});
