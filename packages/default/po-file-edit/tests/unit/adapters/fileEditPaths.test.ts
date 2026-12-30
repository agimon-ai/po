import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileEditPaths } from '../../../src/services/fileEditPaths/sync';

const nativePath = createNodePlatform().path;
const nodeFiles = new NodeExecutionEnv({ cwd: process.cwd() });

let agentDirectory: string;
let repository: string;
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.PI_CODING_AGENT_DIR;
  agentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-agent-'));
  process.env.PI_CODING_AGENT_DIR = agentDirectory;
  repository = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-repo-'));
  execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' });
});

afterEach(() => {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
  fs.rmSync(agentDirectory, { recursive: true, force: true });
  fs.rmSync(repository, { recursive: true, force: true });
});

describe('FileEditPaths', () => {
  it('never recovers missing storage authority from the process', () => {
    expect(() => new FileEditPaths(nativePath, nodeFiles).stateDirectory()).toThrow('admitted home');
    expect(new FileEditPaths(nativePath, nodeFiles, { HOME: repository }).stateDirectory()).toBe(
      path.join(repository, '.po', 'agent', 'po-file-edit'),
    );
  });
  it('keeps session state out of the working tree, repository or not', async () => {
    const paths = new FileEditPaths(nativePath, nodeFiles, process.env);
    const inside = await paths.timelinePath(repository, 'session-a');
    // The snapshots are verbatim copies of files the session touched, so the
    // one place they must never land is git's own storage.
    expect(inside.startsWith(agentDirectory)).toBe(true);
    expect(inside).not.toContain(`${path.sep}.git${path.sep}`);
    expect(fs.existsSync(path.join(repository, '.git', 'po-file-edit'))).toBe(false);
  });

  it('honours the configured agent directory', async () => {
    const paths = new FileEditPaths(nativePath, nodeFiles, process.env);
    expect(paths.stateDirectory()).toBe(path.join(agentDirectory, 'po-file-edit'));
    expect((await paths.timelinePath(repository, 'session-a')).startsWith(paths.stateDirectory())).toBe(true);
  });

  it('names a different file per working directory and per session', async () => {
    const paths = new FileEditPaths(nativePath, nodeFiles, process.env);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-other-'));
    try {
      expect(await paths.timelinePath(repository, 'session-a')).not.toBe(
        await paths.timelinePath(repository, 'session-b'),
      );
      expect(await paths.timelinePath(repository, 'session-a')).not.toBe(await paths.timelinePath(other, 'session-a'));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('puts snapshots beside the timeline they belong to', async () => {
    const paths = new FileEditPaths(nativePath, nodeFiles, process.env);
    const timelinePath = await paths.timelinePath(repository, 'session-a');
    expect(await paths.snapshotsPath(repository, 'session-a')).toBe(timelinePath.replace(/\.jsonl$/u, '.blobs'));
  });

  it('leaves historical snapshots untouched while creating fresh session state', async () => {
    const paths = new FileEditPaths(nativePath, nodeFiles, process.env);
    const historical = [path.join(agentDirectory, 'doom-file-edit'), path.join(repository, '.git', 'doom-file-edit')];
    for (const directory of historical) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'snapshots'), 'untouched');
    }
    const timeline = await paths.timelinePath(repository, 'session-a');
    expect(path.dirname(timeline)).toBe(path.join(agentDirectory, 'po-file-edit'));
    expect(fs.existsSync(timeline)).toBe(false);
    for (const directory of historical) {
      expect(fs.readFileSync(path.join(directory, 'snapshots'), 'utf8')).toBe('untouched');
    }
  });
});
