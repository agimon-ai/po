import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { globalPoConfigPath, parsePoConfig, readPoConfig, repositoryPoConfigPath } from '../src/exports/config';

const platform = createNodePlatform();
let homeDirectory: string;
let repoRoot: string;

function writeConfig(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

beforeEach(() => {
  vi.clearAllMocks();
  homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-home-'));
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-repo-'));
});

afterEach(() => {
  fs.rmSync(homeDirectory, { recursive: true, force: true });
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

describe('Po config paths', () => {
  it('uses the requested global and repository locations', () => {
    expect(globalPoConfigPath(homeDirectory, undefined, platform.path)).toBe(
      path.join(homeDirectory, '.po', 'config.yaml'),
    );
    expect(repositoryPoConfigPath(repoRoot, undefined, platform.path)).toBe(path.join(repoRoot, '.po', 'config.yaml'));
  });
});

describe('readPoConfig', () => {
  it('returns an empty config when neither layer exists', async () => {
    const fs = platform.env(repoRoot);
    await expect(
      readPoConfig(fs, repoRoot, BACKGROUND_CONTEXT, { homeDirectory, path: platform.path }),
    ).resolves.toEqual({});
  });

  it('deep merges repository fields over global planning fields', async () => {
    writeConfig(
      globalPoConfigPath(homeDirectory, undefined, platform.path),
      `modes:
  planning:
    main:
      model: openai-codex/global-main
      thinking: high
    subagents:
      model: openai-codex/global-child
      thinking: medium
`,
    );
    writeConfig(
      repositoryPoConfigPath(repoRoot, undefined, platform.path),
      `modes:
  planning:
    main:
      thinking: max
    subagents:
      model: anthropic/repo-child
`,
    );

    const fs = platform.env(repoRoot);
    await expect(
      readPoConfig(fs, repoRoot, BACKGROUND_CONTEXT, { homeDirectory, path: platform.path }),
    ).resolves.toEqual({
      modes: {
        planning: {
          main: { model: 'openai-codex/global-main', thinking: 'max' },
          subagents: { model: 'anthropic/repo-child', thinking: 'medium' },
        },
      },
    });
  });

  it('reports which file contains invalid planning config', async () => {
    const filePath = repositoryPoConfigPath(repoRoot, undefined, platform.path);
    writeConfig(filePath, 'modes:\n  planning:\n    main:\n      thinking: extreme\n');

    const fs = platform.env(repoRoot);
    await expect(
      readPoConfig(fs, repoRoot, BACKGROUND_CONTEXT, { homeDirectory, path: platform.path }),
    ).rejects.toThrow(`${filePath} requires modes.planning.main.thinking`);
  });
});

describe('parsePoConfig', () => {
  it('accepts the Po Pi project trust field in the shared config file', () => {
    expect(parsePoConfig('projectTrust: always\n', '/tmp/config.yaml')).toEqual({});
  });

  it('keeps plan mode loadable when the shared config contains an editor command', () => {
    expect(parsePoConfig('editor:\n  command: nvim +{line} {file}\n', '/tmp/config.yaml')).toEqual({});
  });

  it('rejects unsupported fields instead of silently ignoring typos', () => {
    expect(() => parsePoConfig('modes:\n  planning:\n    children: {}\n', '/tmp/config.yaml')).toThrow(
      'unsupported modes.planning field(s): children',
    );
  });

  it('rejects a non-object YAML root', () => {
    expect(() => parsePoConfig('- planning\n', '/tmp/config.yaml')).toThrow('must be a YAML object');
  });
});
