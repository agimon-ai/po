import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostScan } from '../../src/composition/poHostRegistry';
import { pruneAfterSync } from '../../src/composition/syncPrune';

const SELF = 4242;
const idle: HostScan = {
  processes: () => [{ pid: SELF, command: 'node /x/po/dist/bin/cli.mjs sync' }],
  listeners: () => [],
};
const homes: string[] = [];

/** A temporary HOME whose Po home is `<HOME>/.po`, as `po sync` resolves it. */
function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-sync-prune-')));
  homes.push(home);
  const poHome = path.join(home, '.po');
  const environment: NodeJS.ProcessEnv = { HOME: home };
  return { home, poHome, environment, runtime: path.join(poHome, 'runtime') };
}

/** Writes a build directory and dates it, so "the one before" is the most recent other key. */
function build(poHome: string, kind: string, key: string, ageMinutes: number): void {
  const directory = path.join(poHome, 'build', kind, key);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'index.html'), key);
  const at = new Date(Date.now() - ageMinutes * 60_000);
  fs.utimesSync(directory, at, at);
}

function entries(poHome: string, kind: string): string[] {
  return fs.readdirSync(path.join(poHome, 'build', kind)).sort();
}

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('pruneAfterSync', () => {
  it('keeps the current key and the one before it, and prunes the runtime under the Po home', async () => {
    const { home, poHome, environment, runtime } = fixture();
    for (const kind of ['web', 'mcp-app']) {
      build(poHome, kind, 'oldest', 30);
      build(poHome, kind, 'older', 20);
      build(poHome, kind, 'previous', 10);
      build(poHome, kind, 'current', 40);
    }
    // An in-flight build's temporary directory is left alone, however old.
    build(poHome, 'web', '.current-abc', 50);
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'package.json'), '{}');
    const pruneRuntime = vi
      .fn()
      .mockResolvedValue({ entries: { removed: 1, bytes: 100 }, content: { files: 2, packages: 1, bytes: 900 } });

    const result = await pruneAfterSync({
      homeDirectory: home,
      environment,
      buildsRoot: poHome,
      webKey: 'current',
      mcpAppKeys: ['current'],
      scan: idle,
      selfPid: SELF,
      pruneRuntime,
    });

    expect(result).toEqual({
      status: 'pruned',
      builds: ['web/older', 'web/oldest', 'mcp-app/older', 'mcp-app/oldest'],
      runtime: { bytes: 1000 },
    });
    expect(entries(poHome, 'web')).toEqual(['.current-abc', 'current', 'previous']);
    expect(entries(poHome, 'mcp-app')).toEqual(['current', 'previous']);
    expect(pruneRuntime).toHaveBeenCalledWith({ dir: runtime, poHome });
  });

  it('leaves a kind alone without a current key, and skips the runtime when nothing is installed', async () => {
    const { home, poHome, environment } = fixture();
    build(poHome, 'web', 'a', 30);
    build(poHome, 'web', 'b', 20);
    build(poHome, 'web', 'c', 10);
    const pruneRuntime = vi.fn();

    const result = await pruneAfterSync({
      homeDirectory: home,
      environment,
      buildsRoot: poHome,
      mcpAppKeys: ['missing-kind'],
      scan: idle,
      selfPid: SELF,
      pruneRuntime,
    });

    expect(result).toEqual({
      status: 'pruned',
      builds: [],
      runtime: { skipped: 'no runtime packages are installed' },
    });
    expect(entries(poHome, 'web')).toEqual(['a', 'b', 'c']);
    expect(pruneRuntime).not.toHaveBeenCalled();
  });

  it('keeps every current MCP app key and the most recent other one', async () => {
    const { home, poHome, environment } = fixture();
    build(poHome, 'mcp-app', 'old', 30);
    build(poHome, 'mcp-app', 'previous', 20);
    build(poHome, 'mcp-app', 'repo', 50);
    build(poHome, 'mcp-app', 'global', 40);

    const result = await pruneAfterSync({
      homeDirectory: home,
      environment,
      buildsRoot: poHome,
      mcpAppKeys: ['repo', 'global'],
      scan: idle,
      selfPid: SELF,
    });

    expect(result).toMatchObject({ builds: ['mcp-app/old'] });
    expect(entries(poHome, 'mcp-app')).toEqual(['global', 'previous', 'repo']);
  });

  it('prunes builds but not the runtime while another Po server runs', async () => {
    const { home, poHome, environment, runtime } = fixture();
    build(poHome, 'web', 'a', 30);
    build(poHome, 'web', 'b', 20);
    build(poHome, 'web', 'current', 10);
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'package.json'), '{}');
    // A staged catalogue folder the manifest dropped: the running server may still import from it.
    fs.mkdirSync(path.join(runtime, 'catalog', 'previous'), { recursive: true });
    const pruneRuntime = vi.fn();
    const serving: HostScan = {
      processes: () => [
        { pid: SELF, command: 'node /x/po/dist/bin/cli.mjs sync' },
        { pid: 9, command: 'node /x/po/dist/bin/serve.mjs --web 7433' },
      ],
      listeners: () => [9],
    };

    const result = await pruneAfterSync({
      homeDirectory: home,
      environment,
      buildsRoot: poHome,
      webKey: 'current',
      scan: serving,
      selfPid: SELF,
      pruneRuntime,
    });

    // The server serves its own published copies, so old build folders go; the runtime may be in use.
    expect(result).toEqual({ status: 'pruned', builds: ['web/a'], runtime: { skipped: 'other Po processes run: 9' } });
    expect(entries(poHome, 'web')).toEqual(['b', 'current']);
    expect(pruneRuntime).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(runtime, 'catalog'))).toEqual(['previous']);
  });

  it('removes staged catalogue folders the runtime manifest no longer lists once no other host runs', async () => {
    const { home, poHome, environment, runtime } = fixture();
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ workspaces: ['catalog/current'] }));
    for (const folder of ['current', 'previous'])
      fs.mkdirSync(path.join(runtime, 'catalog', folder), { recursive: true });
    const pruneRuntime = vi.fn().mockResolvedValue({ content: { files: 0, packages: 0, bytes: 0 } });

    await pruneAfterSync({
      homeDirectory: home,
      environment,
      buildsRoot: poHome,
      scan: idle,
      selfPid: SELF,
      pruneRuntime,
    });

    expect(fs.readdirSync(path.join(runtime, 'catalog'))).toEqual(['current']);
    expect(pruneRuntime).toHaveBeenCalled();
  });

  it('follows PO_HOME for the runtime it prunes', async () => {
    const { home, environment } = fixture();
    const moved = path.join(home, 'elsewhere');
    fs.mkdirSync(path.join(moved, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(moved, 'runtime', 'package.json'), '{}');
    const pruneRuntime = vi.fn().mockResolvedValue({ content: { files: 0, packages: 0, bytes: 0 } });

    const result = await pruneAfterSync({
      homeDirectory: home,
      environment: { ...environment, PO_HOME: moved },
      buildsRoot: moved,
      scan: idle,
      selfPid: SELF,
      pruneRuntime,
    });

    expect(result).toEqual({ status: 'pruned', builds: [], runtime: { bytes: 0 } });
    expect(pruneRuntime).toHaveBeenCalledWith({ dir: path.join(moved, 'runtime'), poHome: moved });
  });

  it('runs upm prune by default on an installed runtime', async () => {
    const { home, environment, runtime } = fixture();
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ name: 'po-runtime', private: true }));

    const result = await pruneAfterSync({
      homeDirectory: home,
      environment,
      buildsRoot: path.join(home, '.po'),
      scan: idle,
      selfPid: SELF,
    });

    expect(result).toMatchObject({ status: 'pruned', builds: [], runtime: { bytes: expect.any(Number) } });
  });
});
