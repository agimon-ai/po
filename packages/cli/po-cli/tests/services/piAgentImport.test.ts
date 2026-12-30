import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { importPiAgent } from '../../src/composition/piAgentImport';

const homes: string[] = [];

function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-pi-import-')));
  homes.push(home);
  const poHome = path.join(home, '.po');
  const notices: string[] = [];
  const run = () =>
    importPiAgent({
      files: createNodePlatform().env(home),
      homeDirectory: home,
      poHome,
      environment: {},
      onNotice: (message) => notices.push(message),
    });
  return { home, poHome, pi: path.join(home, '.pi', 'agent'), notices, run };
}

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

afterEach(() => {
  for (const directory of homes.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('importPiAgent', () => {
  it('imports settings into config.yaml and sign-ins once, leaving ~/.pi untouched', async () => {
    const { home, poHome, pi, notices, run } = setup();
    const piSettings = JSON.stringify({
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5',
      defaultThinkingLevel: 'high',
      enabledModels: ['openai/gpt-5', 'not a ref'],
      packages: [
        'npm:pi-provider-x',
        'extensions/vertex/index.ts',
        '../../repo/bridge',
        './missing-ext',
        { source: 'git:github.com/a/b' },
      ],
    });
    write(path.join(pi, 'settings.json'), piSettings);
    write(path.join(pi, 'auth.json'), '{"anthropic":{"key":"k"}}');
    write(path.join(pi, 'npm', 'node_modules', 'pi-provider-x', 'package.json'), '{}');
    write(path.join(pi, 'extensions', 'vertex', 'index.ts'), 'export {};');
    write(path.join(pi, 'extensions', 'vertex', 'helper.ts'), 'export {};');
    write(path.join(home, 'repo', 'bridge', 'package.json'), '{}');
    write(path.join(poHome, 'agent', 'auth.json'), '{}');
    const before = fs.statSync(path.join(pi, 'auth.json')).mtimeMs;

    const result = await run();

    expect(fs.statSync(path.join(pi, 'auth.json')).mtimeMs).toBe(before);

    expect(result.status).toBe('imported');
    const config = fs.readFileSync(path.join(poHome, 'config.yaml'), 'utf8');
    expect(config).toContain('default: anthropic/claude-sonnet-4-5');
    expect(config).toContain('thinking: high');
    expect(config).toContain('openai/gpt-5');
    expect(config).not.toContain('not a ref');
    expect(config).toContain('npm:pi-provider-x');
    expect(config).toContain('git:github.com/a/b');
    // Local entries become absolute; anything under ~/.pi/agent is copied so Po never reads ~/.pi again.
    const vertex = path.join(poHome, 'agent', 'extensions', 'vertex');
    expect(config).toContain(path.join(vertex, 'index.ts'));
    expect(fs.existsSync(path.join(vertex, 'helper.ts'))).toBe(true);
    expect(config).toContain(path.join(home, 'repo', 'bridge'));
    expect(config).not.toContain(pi);
    expect(config).not.toContain('missing-ext');
    expect(result.skipped).toEqual(expect.arrayContaining([expect.stringContaining('missing-ext')]));
    expect(fs.readFileSync(path.join(poHome, 'agent', 'auth.json'), 'utf8')).toContain('anthropic');
    expect(fs.statSync(path.join(poHome, 'agent', 'auth.json')).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(poHome, 'agent', 'npm', 'node_modules', 'pi-provider-x', 'package.json'))).toBe(
      true,
    );
    expect(result.skipped).toEqual(expect.arrayContaining([expect.stringContaining('not a ref')]));
    expect(notices).toHaveLength(1);
    expect(fs.readFileSync(path.join(pi, 'settings.json'), 'utf8')).toBe(piSettings);

    expect((await run()).status).toBe('already-imported');
    expect(notices).toHaveLength(1);
  });

  it('marks a fresh install done quietly', async () => {
    const { poHome, notices, run } = setup();

    expect(await run()).toEqual({ status: 'imported', copied: [], skipped: [] });
    expect(fs.existsSync(path.join(poHome, 'agent', 'pi-import.json'))).toBe(true);
    expect(fs.existsSync(path.join(poHome, 'config.yaml'))).toBe(false);
    expect(notices).toEqual([]);
  });

  it('keeps existing Po config and sign-ins', async () => {
    const { poHome, pi, run } = setup();
    write(path.join(poHome, 'config.yaml'), 'models:\n  default: openai/gpt-5\n');
    write(path.join(poHome, 'agent', 'auth.json'), '{"openai":{"key":"mine"}}');
    write(path.join(pi, 'settings.json'), '{"defaultProvider":"anthropic","defaultModel":"claude"}');
    write(path.join(pi, 'auth.json'), '{"anthropic":{"key":"k"}}');

    const result = await run();

    expect(fs.readFileSync(path.join(poHome, 'config.yaml'), 'utf8')).toContain('default: openai/gpt-5');
    expect(fs.readFileSync(path.join(poHome, 'agent', 'auth.json'), 'utf8')).toContain('mine');
    expect(result.skipped).toContain('auth.json');
  });

  it('writes no marker when Pi settings are malformed, so it retries', async () => {
    const { poHome, pi, run } = setup();
    write(path.join(pi, 'settings.json'), '{oops');

    await expect(run()).rejects.toThrow();
    expect(fs.existsSync(path.join(poHome, 'agent', 'pi-import.json'))).toBe(false);
  });

  it('fails with ENOTSUP when the filesystem cannot set credential file modes', async () => {
    const { home, poHome, pi } = setup();
    write(path.join(pi, 'auth.json'), '{"anthropic":{"key":"k"}}');
    const base = createNodePlatform().env(home);
    const withoutSetMode = new Proxy(base, {
      get: (target, prop, receiver) => (prop === 'setMode' ? undefined : Reflect.get(target, prop, receiver)),
    });

    await expect(
      importPiAgent({
        files: withoutSetMode,
        homeDirectory: home,
        poHome,
        environment: {},
        onNotice: () => {},
      }),
    ).rejects.toMatchObject({ code: 'ENOTSUP' });
    expect(fs.existsSync(path.join(poHome, 'agent', 'pi-import.json'))).toBe(false);
  });
});
