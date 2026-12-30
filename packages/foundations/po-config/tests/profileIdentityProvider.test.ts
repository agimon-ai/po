import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_PROFILE_IDENTITY_PROVIDER,
  loadProfileCatalogAsync,
  loadProfileManagementCatalogAsync,
  parseIdentityProvider,
} from '../src/exports/profiles';
import { testFs, ioContext } from './testFs';

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('profiles.yaml identityProvider parsing', () => {
  it('defaults to plugin when identityProvider is omitted', async () => {
    const home = tempDir('po-idp-default-home-');
    const repo = tempDir('po-idp-default-repo-');
    const env = createNodePlatform().env(repo);

    writeFile(path.join(home, '.po', 'profiles.yaml'), ['profiles:', '  roots: [agents]'].join('\n'));

    const catalog = await loadProfileCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path);
    const managed = await loadProfileManagementCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path);
    expect(catalog.identityProvider).toBeUndefined();
    expect(managed.identityProvider).toBeUndefined();
    expect(DEFAULT_PROFILE_IDENTITY_PROVIDER).toBe('plugin');
  });

  it('parses identityProvider on personal and repository layers with repository winning', async () => {
    const home = tempDir('po-idp-layers-home-');
    const repo = tempDir('po-idp-layers-repo-');
    const env = createNodePlatform().env(repo);

    writeFile(path.join(home, '.po', 'profiles.yaml'), ['profiles:', '  identityProvider: po'].join('\n'));
    expect((await loadProfileCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path)).identityProvider).toBe('po');
    expect(
      (await loadProfileManagementCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path)).identityProvider,
    ).toBe('po');
    expect((await loadProfileCatalogAsync(testFs, repo, ioContext, home, {}, path)).identityProvider).toBe('po');

    writeFile(path.join(repo, '.po', 'profiles.yaml'), ['profiles:', '  identityProvider: plugin'].join('\n'));
    expect((await loadProfileCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path)).identityProvider).toBe(
      'plugin',
    );
    expect(
      (await loadProfileManagementCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path)).identityProvider,
    ).toBe('plugin');
    expect((await loadProfileCatalogAsync(testFs, repo, ioContext, home, {}, path)).identityProvider).toBe('plugin');
  });

  it('rejects invalid identityProvider values', async () => {
    expect(() => parseIdentityProvider('custom', 'profiles.yaml')).toThrow(/must be "plugin" or "po"/);
    expect(() => parseIdentityProvider(123, 'profiles.yaml')).toThrow(/must be "plugin" or "po"/);
    expect(() => parseIdentityProvider('', 'profiles.yaml')).toThrow(/must be "plugin" or "po"/);

    const home = tempDir('po-idp-bad-home-');
    const repo = tempDir('po-idp-bad-repo-');
    const env = createNodePlatform().env(repo);
    writeFile(path.join(home, '.po', 'profiles.yaml'), ['profiles:', '  identityProvider: invalid'].join('\n'));

    await expect(loadProfileCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path)).rejects.toThrow(
      /must be "plugin" or "po"/,
    );
  });
});
