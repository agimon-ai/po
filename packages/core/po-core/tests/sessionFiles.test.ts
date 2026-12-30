import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSession } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { initializeSessionIdentity, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PO_SESSION_TEMP_DIR,
  PO_SESSION_ARTIFACT_DIR,
  prepareSessionEnvironment,
  sessionTempDirectory,
  removeSessionFiles,
  readSessionFileDirectories,
  readStoredSessionOrigin,
} from '../src/services/sessionFiles';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-session-files-test-'));
  roots.push(root);
  const platform = createNodePlatform({
    homeDirectory: path.join(root, 'home'),
    temporaryDirectory: root,
    sessionsRoot: path.join(root, 'sessions'),
  });
  return { root, platform };
}

describe('session temporary output', () => {
  it('leaves unsupported Node hosts without temp capability even with an explicit override', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    const platform = createNodePlatform({ temporaryDirectory: '/explicit-temp' });
    expect(platform.temporaryDirectory).toBeUndefined();
    expect(
      await prepareSessionEnvironment({
        platform,
        sessionId: 'windows-session',
        environment: { PO_SESSION_TEMP_DIR: '/inherited' },
      }),
    ).toEqual({});
  });

  it('is stable per session and home and rejects invalid identities', () => {
    vi.stubEnv('PO_HOME', '/unexpected');
    const input = {
      path,
      sessionId: 'session-a',
      homeDirectory: '/home/po',
      environment: {},
      temporaryDirectory: '/tmp',
    };
    const directory = sessionTempDirectory(input);
    const namespace = createHash('sha256')
      .update(`${input.homeDirectory}\0${path.join(input.homeDirectory, '.po')}`)
      .digest('hex')
      .slice(0, 24);
    expect(directory).toBe(path.join(input.temporaryDirectory, `po-${namespace}`, 'sessions', input.sessionId));
    expect(sessionTempDirectory(input)).toBe(directory);
    expect(sessionTempDirectory({ ...input, sessionId: 'session-b' })).not.toBe(directory);
    expect(sessionTempDirectory({ ...input, environment: { PO_HOME: '/other' } })).not.toBe(directory);
    expect(() => sessionTempDirectory({ ...input, sessionId: '../escape' })).toThrow('identity');
    expect(() => sessionTempDirectory({ ...input, temporaryDirectory: 'relative' })).toThrow('absolute');
  });

  it('prepares matching private roots without inheriting parent output or changing staging', async () => {
    const { platform } = await fixture();
    const environment = { PO_SESSION_TEMP_DIR: '/parent', PO_TEMP_DIR: '/private-staging', TMPDIR: '/host' };
    const first = await prepareSessionEnvironment({ platform, sessionId: 'parent', environment });
    const second = await prepareSessionEnvironment({ platform, sessionId: 'parent', environment });
    const child = await prepareSessionEnvironment({ platform, sessionId: 'child', environment: first });
    expect(first).toEqual(second);
    expect(child[PO_SESSION_TEMP_DIR]).not.toBe(first[PO_SESSION_TEMP_DIR]);
    expect(first.PO_TEMP_DIR).toBe('/private-staging');
    expect(first.TMPDIR).toBe('/host');
    expect(environment.PO_SESSION_TEMP_DIR).toBe('/parent');
    const stat = await fs.stat(first[PO_SESSION_TEMP_DIR]!);
    expect(stat.mode & 0o777).toBe(0o700);
    await fs.writeFile(path.join(first[PO_SESSION_TEMP_DIR]!, 'keep.txt'), 'keep');
    await prepareSessionEnvironment({ platform, sessionId: 'parent', environment });
    expect(await fs.readFile(path.join(first[PO_SESSION_TEMP_DIR]!, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('uses a host-admitted artifact directory and never inherits one from the environment', async () => {
    const { root, platform } = await fixture();
    const artifactDirectory = path.join(root, 'workspace', '.po', 'artifacts', 'parent');
    const environment = { [PO_SESSION_ARTIFACT_DIR]: '/not-admitted/parent' };
    const parent = await prepareSessionEnvironment({ platform, sessionId: 'parent', environment, artifactDirectory });
    expect(parent[PO_SESSION_ARTIFACT_DIR]).toBe(artifactDirectory);
    const child = await prepareSessionEnvironment({ platform, sessionId: 'child', environment: parent });
    expect(child[PO_SESSION_ARTIFACT_DIR]).toBeUndefined();
    await expect(
      prepareSessionEnvironment({ platform, sessionId: 'child', environment, artifactDirectory }),
    ).rejects.toThrow('Invalid session artifact directory');
  });

  it('rejects unsafe pre-existing session directories and recreates OS-cleaned output', async () => {
    const { platform, root } = await fixture();
    const input = { platform, sessionId: 'one', environment: {} };
    const environment = await prepareSessionEnvironment(input);
    const directory = environment[PO_SESSION_TEMP_DIR]!;
    await fs.rm(directory, { recursive: true });
    await prepareSessionEnvironment(input);
    await fs.rm(directory, { recursive: true });
    await fs.symlink(root, directory);
    await expect(prepareSessionEnvironment(input)).rejects.toThrow('Unsafe');
  });

  it('canonicalizes a symlinked host temp base while protecting Po-owned descendants', async () => {
    const { root, platform } = await fixture();
    const alias = path.join(root, 'host-temp-alias');
    await fs.symlink(root, alias);
    const environment = await prepareSessionEnvironment({
      platform: { ...platform, temporaryDirectory: alias },
      sessionId: 'one',
      environment: {},
    });
    expect(await fs.realpath(environment[PO_SESSION_TEMP_DIR]!)).toBe(environment[PO_SESSION_TEMP_DIR]);
    expect(environment[PO_SESSION_TEMP_DIR]).not.toContain('host-temp-alias');
  });

  it('removes only its output after loading custom roots from durable metadata after restart', async () => {
    const { root, platform } = await fixture();
    const admitted = { PO_HOME: path.join(root, 'custom-home'), PI_CODING_AGENT_DIR: path.join(root, 'custom-agent') };
    const environment = await prepareSessionEnvironment({ platform, sessionId: 'one', environment: admitted });
    const sibling = await prepareSessionEnvironment({ platform, sessionId: 'two', environment: admitted });
    const temporaryDirectory = environment[PO_SESSION_TEMP_DIR]!;
    const defaultArtifactDirectory = path.join(admitted.PI_CODING_AGENT_DIR, 'po-artifacts', 'one');
    const artifactDirectory = path.join(await fs.realpath(root), 'workspace', '.po', 'artifacts', 'one');
    const siblingArtifacts = path.join(path.dirname(artifactDirectory), 'two');
    await fs.mkdir(path.join(artifactDirectory, 'workflow'), { recursive: true });
    await fs.mkdir(siblingArtifacts, { recursive: true });
    await fs.writeFile(path.join(temporaryDirectory, 'scratch.txt'), 'scratch');
    await fs.writeFile(path.join(artifactDirectory, 'workflow', 'result.md'), 'result');
    await fs.writeFile(path.join(siblingArtifacts, 'keep.md'), 'keep');
    await fs.writeFile(path.join(sibling[PO_SESSION_TEMP_DIR]!, 'keep.txt'), 'keep');
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(defaultArtifactDirectory, { recursive: true });
    await fs.writeFile(path.join(workspace, 'keep.txt'), 'keep');
    await fs.symlink(workspace, path.join(artifactDirectory, 'workspace-link'));
    const opened = await platform.sessions.open({ sessionId: 'one' }, BACKGROUND_CONTEXT);
    const stored = createSession(opened.storage);
    await initializeSessionIdentity(
      stored,
      { id: 'one', existing: false, parentSessionId: 'parent' },
      BACKGROUND_CONTEXT,
    );
    await stored.commit(async (tx) => {
      const metadata = await tx.doc(SessionMetadataDoc);
      metadata.execution = JSON.stringify({
        files: { agentDirectory: admitted.PI_CODING_AGENT_DIR, temporaryDirectory, artifactDirectory },
      });
    }, BACKGROUND_CONTEXT);
    await opened.release(BACKGROUND_CONTEXT);
    const restarted = createNodePlatform({
      homeDirectory: platform.homeDirectory,
      temporaryDirectory: path.join(root, 'new-temp'),
      sessionsRoot: path.join(root, 'sessions'),
    });
    const directories = await readSessionFileDirectories(restarted.sessions, 'one', path);
    expect(directories).toEqual({
      agentDirectory: admitted.PI_CODING_AGENT_DIR,
      temporaryDirectory,
      artifactDirectory,
    });
    expect(await readStoredSessionOrigin(restarted.sessions, 'one', path)).toEqual({
      parentSessionId: 'parent',
      directories,
    });
    await removeSessionFiles({
      platform: restarted,
      sessionId: 'one',
      environment: {},
      artifactDirectory: defaultArtifactDirectory,
      directories,
    });
    await expect(fs.stat(temporaryDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(artifactDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.stat(defaultArtifactDirectory)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(siblingArtifacts, 'keep.md'), 'utf8')).toBe('keep');
    expect(await fs.readFile(path.join(sibling[PO_SESSION_TEMP_DIR]!, 'keep.txt'), 'utf8')).toBe('keep');
    expect(await fs.readFile(path.join(workspace, 'keep.txt'), 'utf8')).toBe('keep');
    await removeSessionFiles({
      platform: restarted,
      sessionId: 'one',
      environment: {},
      artifactDirectory,
      directories,
    });
    expect(await readSessionFileDirectories(restarted.sessions, 'one', path)).toEqual(directories);
  });

  it('rejects redirected cleanup roots and invalid saved session roots', async () => {
    const { platform, root } = await fixture();
    const outside = path.join(root, 'workspace');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');
    const artifactDirectory = path.join(root, 'agent', 'po-artifacts', 'one');
    await fs.mkdir(path.dirname(artifactDirectory), { recursive: true });
    await fs.symlink(outside, artifactDirectory);
    await expect(
      removeSessionFiles({ platform, sessionId: 'one', environment: {}, artifactDirectory }),
    ).rejects.toThrow('cleanup failed');
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    await expect(
      removeSessionFiles({ platform, sessionId: '../escape', environment: {}, artifactDirectory }),
    ).rejects.toThrow('identity');
    await expect(readSessionFileDirectories(platform.sessions, '../escape', path)).rejects.toThrow('identity');
    const opened = await platform.sessions.open({ sessionId: 'one' }, BACKGROUND_CONTEXT);
    const stored = createSession(opened.storage);
    await initializeSessionIdentity(stored, { id: 'one', existing: false }, BACKGROUND_CONTEXT);
    await stored.commit(async (tx) => {
      const metadata = await tx.doc(SessionMetadataDoc);
      metadata.execution = JSON.stringify({ files: { agentDirectory: root, temporaryDirectory: outside } });
    }, BACKGROUND_CONTEXT);
    await opened.release(BACKGROUND_CONTEXT);
    await expect(readSessionFileDirectories(platform.sessions, 'one', path)).rejects.toThrow(
      'Invalid saved session temporary',
    );
  });

  it('does not publish an inherited path when an older platform has no temp capability', async () => {
    const { platform } = await fixture();
    const { temporaryDirectory: _unused, ...older } = platform;
    expect(
      await prepareSessionEnvironment({
        platform: older,
        sessionId: 'one',
        environment: { PO_SESSION_TEMP_DIR: '/parent' },
      }),
    ).toEqual({});
  });
});

describe('stored session removal', () => {
  const durable = (root: string, name: string) => path.join(root, 'sessions', 'durable-v1', name);

  it('deletes the database and its sidecars behind the lease and leaves no lock', async () => {
    const { platform, root } = await fixture();
    const opened = await platform.sessions.open({ sessionId: 'one' }, BACKGROUND_CONTEXT);
    await initializeSessionIdentity(createSession(opened.storage), { id: 'one', existing: false }, BACKGROUND_CONTEXT);
    await opened.release(BACKGROUND_CONTEXT);
    await fs.writeFile(durable(root, 'one.sqlite-wal'), '');
    await fs.writeFile(durable(root, 'one.sqlite-shm'), '');
    expect(await platform.sessions.remove!('one', BACKGROUND_CONTEXT)).toBe('removed');
    expect(await fs.readdir(path.join(root, 'sessions', 'durable-v1'))).toEqual([]);
    expect(await platform.sessions.list(BACKGROUND_CONTEXT)).toEqual([]);
    // Idempotent: a session already gone is removed.
    expect(await platform.sessions.remove!('one', BACKGROUND_CONTEXT)).toBe('removed');
    expect(await fs.readdir(path.join(root, 'sessions', 'durable-v1'))).toEqual([]);
  });

  it('answers busy while the session is open and keeps its file', async () => {
    const { platform, root } = await fixture();
    const opened = await platform.sessions.open({ sessionId: 'open' }, BACKGROUND_CONTEXT);
    await initializeSessionIdentity(createSession(opened.storage), { id: 'open', existing: false }, BACKGROUND_CONTEXT);
    expect(await platform.sessions.remove!('open', BACKGROUND_CONTEXT)).toBe('busy');
    await expect(fs.stat(durable(root, 'open.sqlite'))).resolves.toBeDefined();
    await opened.release(BACKGROUND_CONTEXT);
    expect(await platform.sessions.remove!('open', BACKGROUND_CONTEXT)).toBe('removed');
  });

  it('rejects an id that could escape the sessions folder', async () => {
    const { platform } = await fixture();
    await expect(platform.sessions.remove!('../escape', BACKGROUND_CONTEXT)).rejects.toThrow(
      'Invalid SQLite session id',
    );
  });
});
