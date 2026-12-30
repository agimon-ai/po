import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileEditPaths } from '../../../src/services/fileEditPaths/sync';
import { FileSystemEditPaths } from '../../../src/services/fileSystemEditPaths';

const nativePath = createNodePlatform().path;

let agentDirectory: string;
let repository: string;

function paths(environment: Readonly<Record<string, string | undefined>> = { PI_CODING_AGENT_DIR: agentDirectory }) {
  return new FileSystemEditPaths(
    nativePath,
    createNodePlatform({ homeDirectory: agentDirectory }).env(repository),
    environment,
  );
}

beforeEach(() => {
  agentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-agent-'));
  repository = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-repo-'));
});

afterEach(() => {
  fs.rmSync(agentDirectory, { recursive: true, force: true });
  fs.rmSync(repository, { recursive: true, force: true });
});

describe('FileSystemEditPaths', () => {
  it('keeps session state out of the working tree', async () => {
    const timeline = await paths().timelinePath(repository, 'session-a');
    expect(timeline.startsWith(agentDirectory)).toBe(true);
    expect(timeline.startsWith(repository)).toBe(false);
  });

  it('honours the agent directory the host admitted, not the process environment', async () => {
    expect(paths().stateDirectory()).toBe(path.join(agentDirectory, 'po-file-edit'));
    expect((await paths().timelinePath(repository, 'session-a')).startsWith(paths().stateDirectory())).toBe(true);
  });

  it('creates the state directory so the first append can land, and nothing else', async () => {
    const timeline = await paths().timelinePath(repository, 'session-a');
    expect(fs.statSync(path.dirname(timeline)).isDirectory()).toBe(true);
    expect(fs.existsSync(timeline)).toBe(false);
  });

  it('names a different file per working directory and per session', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-other-'));
    try {
      expect(await paths().timelinePath(repository, 'session-a')).not.toBe(
        await paths().timelinePath(repository, 'session-b'),
      );
      expect(await paths().timelinePath(repository, 'session-a')).not.toBe(
        await paths().timelinePath(other, 'session-a'),
      );
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('puts snapshots beside the timeline they belong to', async () => {
    const timeline = await paths().timelinePath(repository, 'session-a');
    expect(await paths().snapshotsPath(repository, 'session-a')).toBe(timeline.replace(/\.jsonl$/u, '.blobs'));
  });

  it('reaches the same timeline through a link to the working directory', async () => {
    const link = path.join(os.tmpdir(), `po-file-edit-fs-link-${path.basename(repository)}`);
    fs.symlinkSync(repository, link, 'dir');
    try {
      expect(await paths().timelinePath(link, 'session-a')).toBe(await paths().timelinePath(repository, 'session-a'));
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  it('names the same files as the Node paths, so a history written on one host is found on the other', async () => {
    const environment = { PI_CODING_AGENT_DIR: agentDirectory };
    expect(await paths(environment).timelinePath(repository, 'session-a')).toBe(
      await new FileEditPaths(
        nativePath,
        createNodePlatform({ homeDirectory: agentDirectory }).env(repository),
        environment,
      ).timelinePath(repository, 'session-a'),
    );
    expect(await paths(environment).snapshotsPath(repository, 'session-a')).toBe(
      await new FileEditPaths(
        nativePath,
        createNodePlatform({ homeDirectory: agentDirectory }).env(repository),
        environment,
      ).snapshotsPath(repository, 'session-a'),
    );
  });

  it.each([
    {
      name: 'reuses the parent key for a child with a parent id',
      env: { [SUBAGENT_CHILD_ENV]: '1', [SUBAGENT_PARENT_SESSION_ENV]: 'root-session' },
      expected: 'root-session',
    },
    {
      name: 'keeps the child key when the parent id is absent',
      env: { [SUBAGENT_CHILD_ENV]: '1' },
      expected: 'child-session',
    },
    { name: 'keeps an ordinary session key', env: {}, expected: 'child-session' },
  ])('$name', ({ env, expected }) => {
    expect(paths().sessionKey('child-session', env)).toBe(expected);
  });

  it('reads the child marker from the environment the host admitted for the session', () => {
    const admitted = paths({ [SUBAGENT_CHILD_ENV]: '1', [SUBAGENT_PARENT_SESSION_ENV]: 'root-session' });
    expect(admitted.sessionKey('child-session')).toBe('root-session');
  });
});
