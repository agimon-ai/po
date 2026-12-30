import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Path } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { PlanPointerService } from '../../../src/services/planPointer';
import { decodePointer } from '../../../src/services/planPointer/record';

const testPath = createNodePlatform().path;

/**
 * The extension and the session's API server are separate processes that never
 * talk. They meet only here, on a record keyed by the session id both of them
 * hold, so what this pins is that a write on one side is readable from the
 * other given nothing but that id.
 */

const temporaries: string[] = [];

function homeDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-pointer-'));
  temporaries.push(directory);
  return directory;
}

/** The adapter as the other process would build it: same home, nothing shared. */
function adapterOn(home: string, env: NodeJS.ProcessEnv = {}): PlanPointerService {
  return new PlanPointerService({ path: testPath, homeDirectory: home, env });
}

afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

describe('the plan pointer', () => {
  it('uses injected Windows semantics for persisted paths and rejects drive-relative records', () => {
    const windows = Path.make({ ...testPath, ...path.win32 });
    const adapter = new PlanPointerService({ path: windows, homeDirectory: 'C:/home' });
    expect(adapter.directory()).toBe(path.win32.join('C:/home', '.po', 'agent', 'po-plan'));
    const decode = (file: string) =>
      decodePointer(windows, new TextEncoder().encode(JSON.stringify({ path: file, title: 'One', writtenAt: 'now' })));
    expect(decode('D:/plans/one.md')?.path).toBe('D:/plans/one.md');
    expect(decode('D:one.md')).toBeUndefined();
  });

  it('reads back what the other half of the session wrote', async () => {
    const home = homeDirectory();
    const record = { path: '/plans/a-plan--1.md', title: 'a-plan', writtenAt: '2026-08-27T00:00:00.000Z', planId: '1' };

    await adapterOn(home).write('session-1', record);

    expect(await adapterOn(home).read('session-1')).toEqual(record);
  });

  it('ignores historical pointers and never clears their records', async () => {
    const pointers = adapterOn(homeDirectory());
    const record = { path: '/plans/old.md', title: 'old', writtenAt: '2026-08-27T00:00:00.000Z' };
    const legacyDirectory = path.join(path.dirname(pointers.directory()), 'doom-plan');
    const legacyPath = path.join(legacyDirectory, path.basename(pointers.pathFor('session-1')));
    fs.mkdirSync(legacyDirectory, { recursive: true });
    const stored = JSON.stringify(record);
    fs.writeFileSync(legacyPath, stored);

    expect(await pointers.read('session-1')).toBeUndefined();
    await pointers.write('session-1', { ...record, title: 'new' });
    expect(path.basename(pointers.directory())).toBe('po-plan');
    expect((await pointers.read('session-1'))?.title).toBe('new');
    await pointers.clear('session-1');
    expect(await pointers.read('session-1')).toBeUndefined();
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(stored);
  });

  it('reports no plan for a session that has written none', async () => {
    expect(await adapterOn(homeDirectory()).read('session-1')).toBeUndefined();
  });

  it('keeps one session out of the record another session wrote', async () => {
    const home = homeDirectory();
    const pointers = adapterOn(home);

    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T00:00:00.000Z' });

    expect(await pointers.read('session-2')).toBeUndefined();
  });

  it('overwrites the record when the plan is rewritten', async () => {
    const home = homeDirectory();
    const pointers = adapterOn(home);

    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T00:00:00.000Z' });
    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T01:00:00.000Z' });

    expect((await pointers.read('session-1'))?.writtenAt).toBe('2026-08-27T01:00:00.000Z');
  });

  it('forgets a session, and forgetting one twice is not an error', async () => {
    const home = homeDirectory();
    const pointers = adapterOn(home);
    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T00:00:00.000Z' });

    await pointers.clear('session-1');
    await pointers.clear('session-1');

    expect(await pointers.read('session-1')).toBeUndefined();
  });

  it('follows PI_CODING_AGENT_DIR, which is where a configured session keeps its state', async () => {
    const home = homeDirectory();
    const agentDirectory = homeDirectory();
    const pointers = adapterOn(home, { PI_CODING_AGENT_DIR: agentDirectory });

    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T00:00:00.000Z' });

    expect(pointers.pathFor('session-1').startsWith(agentDirectory)).toBe(true);
    expect(await adapterOn(home).read('session-1')).toBeUndefined();
  });

  it('keeps the record private, the way the plan file it points at is', async () => {
    const home = homeDirectory();
    const pointers = adapterOn(home);

    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T00:00:00.000Z' });

    expect(fs.statSync(pointers.pathFor('session-1')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(pointers.directory()).mode & 0o777).toBe(0o700);
  });

  it('never puts a session id straight into a filename', () => {
    const pointers = adapterOn(homeDirectory());

    // A host words session ids however it likes, and a path separator inside
    // one would otherwise decide where the record lands.
    expect(path.dirname(pointers.pathFor('../../escape'))).toBe(pointers.directory());
  });

  it('reads a half-written record as no plan rather than as a broken one', async () => {
    const home = homeDirectory();
    const pointers = adapterOn(home);
    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T00:00:00.000Z' });
    fs.writeFileSync(pointers.pathFor('session-1'), '{"path":"/plans/one.md","title"');

    expect(await pointers.read('session-1')).toBeUndefined();
  });

  it('refuses a record naming a relative path, which no other process could resolve', async () => {
    const home = homeDirectory();
    const pointers = adapterOn(home);
    await pointers.write('session-1', { path: '/plans/one.md', title: 'one', writtenAt: '2026-08-27T00:00:00.000Z' });
    fs.writeFileSync(pointers.pathFor('session-1'), JSON.stringify({ path: 'one.md', title: 'one', writtenAt: 'x' }));

    expect(await pointers.read('session-1')).toBeUndefined();
  });
});
