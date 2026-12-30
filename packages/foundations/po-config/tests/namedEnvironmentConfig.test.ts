import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { isPoConfigScopeError } from '../src/dataTypes/configErrors';
import { createWorkspaceConfigService, readPoConfig } from '../src/services/config';
import {
  globalPoConfigPath,
  isGlobalPoConfigRoot,
  namedConfigEnvironment,
  repositoryConfigFor,
  repositoryPoConfigPath,
} from '../src/services/config/core';
import { createConfigStore } from '../src/services/configStore';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('named checkout environments', () => {
  it('reads the workspace config from .po/<name> under --environment, and .po otherwise', () => {
    expect(repositoryPoConfigPath('/repo', undefined, path)).toBe(path.join('/repo', '.po', 'config.yaml'));
    expect(repositoryPoConfigPath('/repo', { PO_ENVIRONMENT: 'local' }, path)).toBe(
      path.join('/repo', '.po', 'local', 'config.yaml'),
    );
    for (const name of ['dev', 'test', 'staging', 'local'])
      expect(namedConfigEnvironment({ PO_ENVIRONMENT: name })).toBe(name);
    // Only the four named environments move the folder; anything else cannot steer the path.
    for (const name of ['../escape', 'prod', '']) {
      expect(namedConfigEnvironment({ PO_ENVIRONMENT: name })).toBeUndefined();
      expect(repositoryPoConfigPath('/repo', { PO_ENVIRONMENT: name }, path)).toBe(
        path.join('/repo', '.po', 'config.yaml'),
      );
    }
  });

  it('treats the checkout as host only when its .po/<name> is the environment home', () => {
    const environment = { PO_ENVIRONMENT: 'local', PO_HOME: path.join('/checkout', '.po', 'local') };
    expect(isGlobalPoConfigRoot(path, '/checkout', '/home/me', environment)).toBe(true);
    expect(repositoryConfigFor(path, '/checkout', '/home/me', environment)).toBeUndefined();
    expect(repositoryConfigFor(path, '/other', '/home/me', environment)).toBe(
      path.join('/other', '.po', 'local', 'config.yaml'),
    );
  });

  it('keeps installed Po Test out of the home of the host that runs from the checkout', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-named-env-')));
    roots.push(root);
    const checkout = path.join(root, 'checkout');
    const environment = { PO_ENVIRONMENT: 'test', PO_HOME: path.join(root, '.po-test') };
    fs.mkdirSync(path.join(checkout, '.po', 'test'), { recursive: true });
    // A host config. As a workspace config it is refused.
    fs.writeFileSync(path.join(checkout, '.po', 'test', 'config.yaml'), 'voice:\n  mode: live\n');
    const env = createNodePlatform().env(root);
    const read = () => readPoConfig(env, checkout, context, { path, homeDirectory: root, environment });
    expect((await read()).voice).toBeUndefined();
    expect(repositoryPoConfigPath(checkout, environment, path)).toBe(path.join(checkout, '.po', 'config.yaml'));
    // The refusal says what to do, and a server can tell it from an internal failure.
    fs.writeFileSync(path.join(checkout, '.po', 'config.yaml'), 'voice:\n  mode: live\n');
    const refused = await read().catch((error: unknown) => error);
    expect(isPoConfigScopeError(refused)).toBe(true);
    expect((refused as Error).message).toContain('voice.mode is global-only');
  });

  it('never reads the stable home as a workspace of installed Po Test', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-named-env-')));
    roots.push(root);
    const environment = { PO_ENVIRONMENT: 'test', PO_HOME: path.join(root, '.po-test') };
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.mkdirSync(environment.PO_HOME, { recursive: true });
    fs.writeFileSync(path.join(root, '.po', 'config.yaml'), 'voice:\n  mode: live\nsubagents:\n  model: a/stable\n');
    fs.writeFileSync(path.join(environment.PO_HOME, 'config.yaml'), 'subagents:\n  model: a/po-test\n');
    const files = createNodePlatform().env(root);
    expect(repositoryConfigFor(path, root, root, environment)).toBeUndefined();
    // The host store has no workspace, so it reads from the home directory.
    const store = createConfigStore({ level: 'host', path, fs: files, context, homeDirectory: root, environment });
    const settings = await store.effective();
    expect(settings.subagents?.model).toBe('a/po-test');
    expect(settings.voice).toBeUndefined();
  });
  it('merges host .po/<name> and workspace .po/<name> files and ignores the stable workspace file', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-named-env-')));
    roots.push(root);
    const checkout = path.join(root, 'checkout');
    const workspace = path.join(root, 'workspace');
    const environment = { PO_ENVIRONMENT: 'local', PO_HOME: path.join(checkout, '.po', 'local') };
    fs.mkdirSync(path.join(checkout, '.po', 'local'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.po', 'local'), { recursive: true });
    fs.writeFileSync(globalPoConfigPath(root, environment, path), 'subagents:\n  model: a/host-local\n');
    fs.writeFileSync(path.join(workspace, '.po', 'config.yaml'), 'projectTrust: never\n');
    fs.writeFileSync(path.join(workspace, '.po', 'local', 'config.yaml'), 'projectTrust: always\n');
    const env = createNodePlatform().env(root);
    const config = await readPoConfig(env, workspace, context, { path, homeDirectory: root, environment });
    expect(config.subagents?.model).toBe('a/host-local');
    expect(config.projectTrust).toBe('always');
    const service = createWorkspaceConfigService({
      path,
      fs: env,
      homeDirectory: root,
      environment,
      workspaceRoot: workspace,
    });
    expect(service.path).toBe(path.join(workspace, '.po', 'local', 'config.yaml'));
    const stable = await readPoConfig(env, workspace, context, { path, homeDirectory: root, environment: {} });
    expect(stable.projectTrust).toBe('never');
  });
});
