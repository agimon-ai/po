import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startAgentDesktopSession } from '../../src/adapters/macos/agentDesktopSession';

const directories: string[] = [];

async function fakeCli(mode = 'normal') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'po-agent-desktop-test-'));
  directories.push(directory);
  const executable = path.join(directory, 'agent-desktop');
  const log = path.join(directory, 'operations');
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const root = process.env.AGENT_DESKTOP_HOME;
const mode = ${JSON.stringify(mode)};
const id = 'run-123-456-0';
const log = ${JSON.stringify(log)};
// Node can forward this macOS text-encoding setting even with an explicit env.
const env = Object.keys(process.env).filter((key) => key !== '__CF_USER_TEXT_ENCODING').sort();
fs.appendFileSync(log, JSON.stringify({ args, root, env }) + '\\n');
const emit = (data) => console.log(JSON.stringify({ version: '2.6', command: 'session', ok: true, data }));
if (args[1] === 'start') {
  fs.writeFileSync(path.join(root, 'cursor'), id);
  if (mode === 'partial') {
    console.error('sensitive diagnostic');
    process.exit(1);
  }
  setTimeout(() => emit({ session_id: id, trace: 'off', artifacts: 'events', rendered: mode !== 'unrendered' }), mode === 'slow' ? 250 : 0);
} else if (args[1] === 'list') {
  emit({ sessions: fs.existsSync(path.join(root, 'cursor')) ? [{ session_id: id }] : [] });
} else if (args[1] === 'end' && args[2] === '--session' && args[3] === id) {
  const retryMarker = path.join(root, 'retried');
  if (mode === 'retry' && !fs.existsSync(retryMarker)) {
    fs.writeFileSync(retryMarker, '');
    process.exit(1);
  }
  fs.rmSync(path.join(root, 'cursor'), { force: true });
  emit({ session_id: id, ended_at: 123 });
} else process.exit(2);
`,
    { mode: 0o700 },
  );
  return {
    executable,
    async operations() {
      const contents = await readFile(log, 'utf8').catch(() => '');
      return contents
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              args: string[];
              root: string;
              env: string[];
            },
        );
    },
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('agent-desktop cursor session', () => {
  it('starts isolated, no-trace sessions and tears each down exactly once', async () => {
    const cli = await fakeCli();
    const first = await startAgentDesktopSession(cli.executable);
    try {
      const second = await startAgentDesktopSession(cli.executable);
      try {
        expect(first.stateRoot).not.toBe(second.stateRoot);
        expect((await stat(first.stateRoot)).mode & 0o777).toBe(0o700);
        await Promise.all([first.close(), first.close()]);
        await expect(stat(first.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(second.stateRoot)).resolves.toBeDefined();
        expect(await cli.operations()).toEqual([
          { args: ['session', 'start', '--no-trace', '--cursor'], root: first.stateRoot, env: ['AGENT_DESKTOP_HOME'] },
          { args: ['session', 'start', '--no-trace', '--cursor'], root: second.stateRoot, env: ['AGENT_DESKTOP_HOME'] },
          {
            args: ['session', 'end', '--session', first.sessionId],
            root: first.stateRoot,
            env: ['AGENT_DESKTOP_HOME'],
          },
        ]);
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });

  it.each([
    ['partial', ['start', 'list', 'end']],
    ['unrendered', ['start', 'end']],
  ])('fails closed and cleans up a %s start', async (mode, expected) => {
    const cli = await fakeCli(mode);
    await expect(startAgentDesktopSession(cli.executable)).rejects.toMatchObject({ code: 'desktop_unavailable' });
    const operations = await cli.operations();
    expect(operations.map(({ args }) => args[1])).toEqual(expected);
    await expect(stat(operations[0]!.root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not spawn for a pre-cancelled request and cleans up cancellation in flight', async () => {
    const cli = await fakeCli('slow');
    await expect(startAgentDesktopSession(cli.executable, AbortSignal.abort())).rejects.toMatchObject({
      code: 'request_cancelled',
    });
    expect(await cli.operations()).toEqual([]);
    const controller = new AbortController();
    const running = startAgentDesktopSession(cli.executable, controller.signal);
    const rejected = expect(running).rejects.toMatchObject({ code: 'request_cancelled' });
    await expect.poll(async () => (await cli.operations()).length).toBe(1);
    controller.abort();
    await rejected;
    const operations = await cli.operations();
    expect(operations.map(({ args }) => args[1])).toEqual(['start', 'end']);
    await expect(stat(operations[0]!.root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves private state and permits retry when teardown is not confirmed', async () => {
    const cli = await fakeCli('retry');
    const session = await startAgentDesktopSession(cli.executable);
    try {
      await expect(session.close()).rejects.toMatchObject({ code: 'outcome_uncertain' });
      await expect(stat(path.join(session.stateRoot, 'cursor'))).resolves.toBeDefined();
    } finally {
      await session.close();
    }
    await expect(stat(session.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
