import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ToolSource } from '@agimon-ai/po-core/toolInventory';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { buildContextDetail } from '../../../src/services/contextDetail';
import {
  findContextItem,
  readContextDetail,
  removeContextDetail,
  safeName,
  writeContextDetail,
} from '../../../src/services/contextDetailStore';
import * as edgeStore from '../../../src/services/contextDetailStore/index.edge';
import { projectContext } from '../../../src/services/contextProjection';
import type { ContextSkillInventory as SkillEntry } from '../../../src/services/contextProjection';
import { piAgentDirectory } from '../../../src/services/piSettings';
import { prepareSessionEnvironment } from '../../../src/services/sessionFiles';

it('shares edge detail only across preparations of the same admitted environment', async () => {
  const input = { platform: createNodePlatform(), sessionId: 'shared', environment: {} };
  const writer = await prepareSessionEnvironment(input);
  const reader = await prepareSessionEnvironment(input);
  const other = await prepareSessionEnvironment({ ...input, environment: {} });
  edgeStore.writeContextDetail(undefined, 'shared', 7, [], writer);
  expect(edgeStore.readContextDetail(undefined, 'shared', reader)?.revision).toBe(7);
  expect(edgeStore.readContextDetail(undefined, 'shared', other)).toBeUndefined();
  edgeStore.removeContextDetail(undefined, 'shared', writer);
  expect(edgeStore.readContextDetail(undefined, 'shared', reader)).toBeUndefined();
});

/** Where the Node store keeps one session's detail. */
const contextDetailPath = (sessionId: string, environment: NodeJS.ProcessEnv): string =>
  path.join(piAgentDirectory(environment, os.homedir(), path), 'po-context', `${safeName(sessionId)}.json`);

const countTokens = (text: string): number => Math.ceil(text.length / 4);

const directories: string[] = [];

function temporaryAgentDirectory(): NodeJS.ProcessEnv {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-context-detail-'));
  directories.push(directory);
  return { PI_CODING_AGENT_DIR: directory };
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function source(overrides: Partial<ToolSource> & Pick<ToolSource, 'key' | 'kind' | 'tools'>): ToolSource {
  return { label: overrides.key, ...overrides } as ToolSource;
}

describe('buildContextDetail', () => {
  it('carries the prose and the schema the projection leaves behind', () => {
    const items = buildContextDetail({
      sources: [
        source({
          key: '/x/pi.mjs',
          kind: 'extension',
          packageName: '@agimon-ai/po-read',
          tools: [
            {
              name: 'read',
              description: 'Reads a file',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
              promptSnippet: 'read files before editing',
              active: true,
            },
          ],
        }),
      ],
      skills: [],
      countTokens,
    });

    expect(items).toHaveLength(1);
    const detail = items[0];
    expect(detail).toMatchObject({
      itemKind: 'tool',
      name: 'read',
      owner: '@agimon-ai/po-read',
      source: 'extension',
      description: 'Reads a file',
      promptSnippet: 'read files before editing',
    });
    expect(detail?.itemKind === 'tool' ? detail.parameters : undefined).toEqual({
      type: 'object',
      properties: { path: { type: 'string' } },
    });
  });

  // A tool is sent twice over and the halves are cut differently, so the split
  // is what tells a reader whether it is the schema or the prose that is dear.
  it('splits a tool cost into schema and prompt', () => {
    const items = buildContextDetail({
      sources: [
        source({
          key: '/x/pi.mjs',
          kind: 'extension',
          packageName: '@agimon-ai/po-read',
          tools: [{ name: 'read', description: 'Reads a file', active: true }],
        }),
      ],
      skills: [],
      countTokens,
    });

    const detail = items[0];
    const tokens = detail?.itemKind === 'tool' ? detail.tokens : undefined;
    expect(tokens?.schemaTokens).toBeGreaterThan(0);
    expect(tokens?.totalTokens).toBe((tokens?.schemaTokens ?? 0) + (tokens?.promptTokens ?? 0));
  });

  it('describes a skill by where it lives, because it has no schema', () => {
    const skill: SkillEntry = {
      name: 'playwriter',
      description: 'Drives a browser',
      filePath: '/repo/.agents/skills/playwriter/SKILL.md',
      group: 'plugins',
      owner: 'testing',
      modelInvocable: true,
      promptTokens: 42,
    };

    const items = buildContextDetail({ sources: [], skills: [skill], countTokens });

    expect(items[0]).toEqual({
      itemKind: 'skill',
      name: 'playwriter',
      owner: 'testing',
      source: 'plugin',
      active: true,
      tokens: 42,
      description: 'Drives a browser',
      filePath: '/repo/.agents/skills/playwriter/SKILL.md',
      modelInvocable: true,
    });
  });

  it('carries the system prompt as one addressable item', () => {
    const items = buildContextDetail({
      sources: [],
      skills: [],
      countTokens,
      systemPrompt: { text: 'You are a lazy senior developer.', tokens: 8, stage: 'base' },
    });

    expect(items).toEqual([
      { itemKind: 'prompt', name: 'system', tokens: 8, stage: 'base', text: 'You are a lazy senior developer.' },
    ]);
  });

  it('leaves the prompt out when the host has none to report', () => {
    expect(buildContextDetail({ sources: [], skills: [], countTokens })).toEqual([]);
  });
});

describe('the detail store', () => {
  it.each([
    ['node', writeContextDetail, readContextDetail],
    ['edge', edgeStore.writeContextDetail, edgeStore.readContextDetail],
  ] as const)('round-trips the current projection in the %s store', (_name, write, read) => {
    const environment = temporaryAgentDirectory();
    const projection = projectContext({
      revision: 3,
      preset: 'work',
      domains: [],
      groups: [],
      attribution: {},
      sources: [],
      skills: [],
      countTokens,
    });
    expect(write(createNodePlatform(), 'projection', 3, [], environment, projection)).toBe(true);
    expect(read(createNodePlatform(), 'projection', environment)?.projection).toEqual(projection);
    expect(write(createNodePlatform(), 'projection', 4, [], environment)).toBe(true);
    expect(read(createNodePlatform(), 'projection', environment)?.projection).toBeUndefined();
    edgeStore.removeContextDetail(createNodePlatform(), 'projection', environment);
  });

  it('round-trips what the agent wrote', () => {
    const environment = temporaryAgentDirectory();
    const items = buildContextDetail({
      sources: [
        source({ key: '/x/pi.mjs', kind: 'core', tools: [{ name: 'bash', description: 'Runs', active: true }] }),
      ],
      skills: [],
      countTokens,
    });

    expect(writeContextDetail(createNodePlatform(), 's1', 3, items, environment)).toBe(true);
    const file = readContextDetail(createNodePlatform(), 's1', environment);
    expect(file?.revision).toBe(3);
    expect(findContextItem(file!, 'tool', 'bash')?.name).toBe('bash');
    expect(findContextItem(file!, 'skill', 'bash')).toBeUndefined();
  });

  it('finds the system prompt the way the panel asks for it', () => {
    const environment = temporaryAgentDirectory();
    const items = buildContextDetail({
      sources: [],
      skills: [],
      countTokens,
      systemPrompt: { text: 'plan mode is active', tokens: 5, stage: 'effective' },
    });

    writeContextDetail(createNodePlatform(), 's2', 1, items, environment);
    const file = readContextDetail(createNodePlatform(), 's2', environment);
    const prompt = findContextItem(file!, 'prompt', 'system');

    expect(prompt?.itemKind === 'prompt' ? prompt.text : undefined).toBe('plan mode is active');
  });

  it.skipIf(process.platform === 'win32')('keeps the store private to the owner', () => {
    const environment = temporaryAgentDirectory();
    writeContextDetail(createNodePlatform(), 's3', 1, [], environment);
    const target = contextDetailPath('s3', environment);

    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
  });

  it('says nothing rather than throwing when no session has written', () => {
    expect(readContextDetail(createNodePlatform(), 'never', temporaryAgentDirectory())).toBeUndefined();
  });

  it('leaves nothing behind once a session is gone', () => {
    const environment = temporaryAgentDirectory();
    writeContextDetail(createNodePlatform(), 's1', 1, [], environment);

    removeContextDetail(createNodePlatform(), 's1', environment);

    expect(fs.existsSync(contextDetailPath('s1', environment))).toBe(false);
    expect(readContextDetail(createNodePlatform(), 's1', environment)).toBeUndefined();
  });

  // The id reaches the reading end from a query string, so it must never be
  // able to name a file outside the store.
  it('keeps a hostile session id inside the store directory', () => {
    const environment = temporaryAgentDirectory();
    const target = contextDetailPath('../../escape', environment);

    expect(path.dirname(target)).toBe(path.join(environment.PI_CODING_AGENT_DIR!, 'po-context'));
  });
});
