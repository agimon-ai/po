import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { globalPoConfigPath, repositoryPoConfigPath } from '@agimon-ai/po-config/config';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { resolveWebTemplateDecision } from '../../src/builders/server/webTemplateDecision';

const directories: string[] = [];

function fixture(): {
  homeDirectory: string;
  cwd: string;
  workspaces: { id: string; root: string }[];
  environment: NodeJS.ProcessEnv;
  notice: Mock<(message: string) => void>;
} {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-template-'));
  directories.push(directory);
  const homeDirectory = path.join(directory, 'home');
  const root = path.join(directory, 'repo');
  fs.mkdirSync(homeDirectory);
  fs.mkdirSync(root);
  return {
    homeDirectory,
    cwd: root,
    workspaces: [{ id: 'launch', root }],
    environment: {},
    notice: vi.fn<(message: string) => void>(),
  };
}

function config(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text);
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('resolveWebTemplateDecision', () => {
  it('mounts the containing launch workspace but ignores its repository template, independent of remembered workspace order', async () => {
    const options = fixture();
    config(globalPoConfigPath(options.homeDirectory, undefined, cliHost.path), 'web:\n  template: global\n');
    config(repositoryPoConfigPath(options.cwd, undefined, cliHost.path), 'web:\n  template: repository\n');
    options.workspaces.unshift({ id: 'unrelated', root: path.join(options.homeDirectory, 'other') });
    options.cwd = path.join(options.cwd, 'packages', 'web');

    expect(await resolveWebTemplateDecision(options)).toEqual({
      id: 'global',
      mount: { scope: 'workspace', workspaceId: 'launch' },
    });
  });

  it('matches the longest admitted ancestor and does not match sibling path prefixes', async () => {
    const options = fixture();
    const root = options.cwd;
    options.workspaces.push({ id: 'nested', root: path.join(root, 'nested') });
    options.cwd = path.join(root, 'nested', 'src');
    expect(await resolveWebTemplateDecision(options)).toEqual({ mount: { scope: 'workspace', workspaceId: 'nested' } });

    options.cwd = `${root}-sibling`;
    expect(await resolveWebTemplateDecision(options)).toEqual({ mount: { scope: 'host' } });
    expect(options.workspaces).toEqual([
      { id: 'launch', root },
      { id: 'nested', root: path.join(root, 'nested') },
    ]);
  });

  it('uses only global config for a launch outside admitted roots and omits an unset id', async () => {
    const options = fixture();
    config(repositoryPoConfigPath(options.cwd, undefined, cliHost.path), 'web:\n  template: repository\n');
    options.cwd = options.homeDirectory;
    expect(await resolveWebTemplateDecision(options)).toEqual({ mount: { scope: 'host' } });

    config(globalPoConfigPath(options.homeDirectory, undefined, cliHost.path), 'web:\n  template: global\n');
    expect(await resolveWebTemplateDecision(options)).toEqual({ id: 'global', mount: { scope: 'host' } });
  });

  it('keeps normal initial admission canonical for a member checkout outside its workspace root', async () => {
    const options = fixture();
    config(repositoryPoConfigPath(options.cwd, undefined, cliHost.path), 'web:\n  template: canonical\n');
    config(globalPoConfigPath(options.homeDirectory, undefined, cliHost.path), 'web:\n  template: global\n');
    options.cwd = path.join(options.homeDirectory, 'worktree');
    expect(await resolveWebTemplateDecision({ ...options, launchWorkspaceId: 'launch' })).toEqual({
      id: 'global',
      mount: { scope: 'workspace', workspaceId: 'launch' },
    });
    // A no-session launch does not admit a member checkout to discover its canonical root.
    expect(await resolveWebTemplateDecision(options)).toEqual({ id: 'global', mount: { scope: 'host' } });
  });

  it('reads native.template for the phone app without inheriting web.template', async () => {
    const options = fixture();
    config(
      globalPoConfigPath(options.homeDirectory, undefined, cliHost.path),
      'web:\n  template: elegant\nnative:\n  template: advanced\n',
    );
    config(
      repositoryPoConfigPath(options.cwd, undefined, cliHost.path),
      'web:\n  template: repository\nnative:\n  template: repository\n',
    );
    expect(await resolveWebTemplateDecision({ ...options, host: 'native' })).toEqual({
      id: 'advanced',
      mount: { scope: 'workspace', workspaceId: 'launch' },
    });
    expect((await resolveWebTemplateDecision(options)).id).toBe('elegant');

    config(globalPoConfigPath(options.homeDirectory, undefined, cliHost.path), 'web:\n  template: elegant\n');
    expect(await resolveWebTemplateDecision({ ...options, host: 'native' })).toEqual({
      mount: { scope: 'workspace', workspaceId: 'launch' },
    });
  });

  it('carries web.backdrop to the cockpit, repository over global, and never to the phone app', async () => {
    const options = fixture();
    config(
      globalPoConfigPath(options.homeDirectory, undefined, cliHost.path),
      'web:\n  backdrop: backdrop-bamboo/bamboo\n',
    );
    config(repositoryPoConfigPath(options.cwd, undefined, cliHost.path), 'web:\n  backdrop: none\n');
    expect(await resolveWebTemplateDecision(options)).toEqual({
      backdrop: 'none',
      mount: { scope: 'workspace', workspaceId: 'launch' },
    });
    expect((await resolveWebTemplateDecision({ ...options, host: 'native' })).backdrop).toBeUndefined();
  });
  it('reads changed settings fresh on each compositions request', async () => {
    const options = fixture();
    const file = globalPoConfigPath(options.homeDirectory, undefined, cliHost.path);
    config(file, 'web:\n  template: first\n');
    expect((await resolveWebTemplateDecision(options)).id).toBe('first');
    config(file, 'web:\n  template: second\n');
    expect((await resolveWebTemplateDecision(options)).id).toBe('second');
    config(file, '{}\n');
    expect((await resolveWebTemplateDecision(options)).id).toBeUndefined();
  });

  it('warns and preserves the mount without an id when config cannot be parsed', async () => {
    const options = fixture();
    config(repositoryPoConfigPath(options.cwd, undefined, cliHost.path), 'web: [\n');
    expect(await resolveWebTemplateDecision(options)).toEqual({ mount: { scope: 'workspace', workspaceId: 'launch' } });
    expect(options.notice).toHaveBeenCalledWith(expect.stringContaining('Web template configuration unavailable:'));
  });
});
