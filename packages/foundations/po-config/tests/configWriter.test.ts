import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parsePoConfig } from '../src/exports/config';
import {
  setPoConfigValueAsync,
  unsetPoConfigValueAsync,
  writePoConfigValuesAsync,
  type PoConfigEdit,
  type WritePoConfigOptions,
} from '../src/exports/configWriter';

let directory: string;
let filePath: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-config-writer-'));
  filePath = path.join(directory, 'config.yaml');
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

const read = (): string => fs.readFileSync(filePath, 'utf8');
const siblings = (): string[] => fs.readdirSync(directory).filter((entry) => entry !== 'config.yaml');
const env = () => createNodePlatform().env(directory);

const implementations = [
  {
    name: 'async over FileSystem',
    write: (file: string, edits: readonly PoConfigEdit[], options?: Omit<WritePoConfigOptions, 'path'>) =>
      writePoConfigValuesAsync(env(), file, edits, context, { ...options, path }),
    set: (file: string, keyPath: readonly string[], value: string, options?: Omit<WritePoConfigOptions, 'path'>) =>
      setPoConfigValueAsync(env(), file, keyPath, value, context, { ...options, path }),
    unset: (file: string, keyPath: readonly string[], options?: Omit<WritePoConfigOptions, 'path'>) =>
      unsetPoConfigValueAsync(env(), file, keyPath, context, { ...options, path }),
  },
];

describe.each(implementations)('$name', (implementation) => {
  const writePoConfigValues = implementation.write;
  const setPoConfigValue = implementation.set;
  const unsetPoConfigValue = implementation.unset;

  describe('writePoConfigValues', () => {
    it('preserves comments and unrelated keys', async () => {
      fs.writeFileSync(filePath, '# keep this comment\nmodes:\n  planning:\n    main:\n      thinking: high\n');
      await setPoConfigValue(filePath, ['editor', 'command'], 'nvim +{line} {file}');
      const output = read();
      expect(output).toContain('# keep this comment');
      expect(output).toContain('thinking: high');
      expect(parsePoConfig(output, filePath).editor?.command).toBe('nvim +{line} {file}');
    });

    it('seeds an absent file as a block map rather than a flow map', async () => {
      await setPoConfigValue(filePath, ['editor', 'command'], 'vi {file}');
      // The flow form `{ editor: { command: vi {file} } }` also parses, so asserting
      // a round trip alone would not catch it. yaml keeps whichever style it started
      // with, so a flow seed makes every later write grow one unreadable line.
      expect(read()).toBe('editor:\n  command: vi {file}\n');
    });

    it('applies a set and an unset as one write, for the exclusive model keys', async () => {
      fs.writeFileSync(filePath, 'voice:\n  adapters:\n    mlx-whisper:\n      model:\n        path: /models/a.bin\n');
      await writePoConfigValues(filePath, [
        { keyPath: ['voice', 'adapters', 'mlx-whisper', 'model', 'id'], value: 'mlx-community/whisper-small-mlx' },
        { keyPath: ['voice', 'adapters', 'mlx-whisper', 'model', 'path'] },
      ]);
      const model = parsePoConfig(read(), filePath).voice?.adapters?.['mlx-whisper']?.model;
      expect(model).toEqual({ id: 'mlx-community/whisper-small-mlx' });
    });

    it('rejects a value the schema refuses and leaves the file byte-identical', async () => {
      const original = 'voice:\n  engine: auto\n';
      fs.writeFileSync(filePath, original);
      await expect(setPoConfigValue(filePath, ['voice', 'engine'], 'bogus')).rejects.toThrow(
        'requires voice.engine to be one of',
      );
      expect(read()).toBe(original);
      expect(siblings()).toEqual([]);
    });

    it('refuses to overwrite malformed YAML', async () => {
      fs.writeFileSync(filePath, 'modes: [\n');
      await expect(setPoConfigValue(filePath, ['editor', 'command'], 'vi {file}')).rejects.toThrow(
        'Could not parse Po config',
      );
      expect(read()).toBe('modes: [\n');
      expect(siblings()).toEqual([]);
    });
  });

  describe('unsetPoConfigValue', () => {
    it('is a no-op when an ancestor is missing', async () => {
      const original = 'projectTrust: ask\n';
      fs.writeFileSync(filePath, original);
      // deleteIn throws `Expected YAML collection at voice` rather than treating the
      // key as already absent, so the guard is what makes clearing safe.
      await expect(unsetPoConfigValue(filePath, ['voice', 'engine'])).resolves.toBeUndefined();
      expect(read()).toBe(original);
    });

    it('prunes ancestors left empty rather than leaving an invalid adapter', async () => {
      fs.writeFileSync(
        filePath,
        'projectTrust: ask\nvoice:\n  adapters:\n    whisper-cpp:\n      model:\n        path: /models/a.bin\n',
      );
      await unsetPoConfigValue(filePath, ['voice', 'adapters', 'whisper-cpp', 'model', 'path']);
      const output = read();
      // An adapter kept as `{}` fails parseAdapter, which requires a model.
      expect(output).not.toContain('whisper-cpp');
      expect(output).toContain('projectTrust: ask');
      expect(parsePoConfig(output, filePath).voice).toBeUndefined();
    });

    it('stops pruning at the first ancestor that still holds something', async () => {
      fs.writeFileSync(filePath, 'voice:\n  engine: auto\n  recorder:\n    device: none:default\n');
      await unsetPoConfigValue(filePath, ['voice', 'recorder', 'device']);
      const parsed = parsePoConfig(read(), filePath);
      expect(parsed.voice?.recorder).toBeUndefined();
      expect(parsed.voice?.engine).toBe('auto');
    });
  });

  describe('writePoConfigValues edge cases', () => {
    it('does nothing when handed no edits', async () => {
      await writePoConfigValues(filePath, []);
      expect(fs.existsSync(filePath)).toBe(false);
    });

    it('keeps an emptied ancestor when pruning is off', async () => {
      fs.writeFileSync(filePath, 'voice:\n  engine: auto\n  recorder:\n    device: none:default\n');
      await writePoConfigValues(filePath, [{ keyPath: ['voice', 'recorder', 'device'] }], { prune: false });
      expect(read()).toContain('recorder');
    });

    it('creates the parent directory for a config that does not exist yet', async () => {
      const nested = path.join(directory, 'nested', 'config.yaml');
      await setPoConfigValue(nested, ['projectTrust'], 'always');
      expect(parsePoConfig(fs.readFileSync(nested, 'utf8'), nested).projectTrust).toBe('always');
    });
  });

  describe('file modes', () => {
    const mode = (target: string): number => fs.statSync(target).mode & 0o777;

    it('writes the global file private and the repository file shared, in new folders', async () => {
      const globalPath = path.join(directory, 'home', '.po', 'config.yaml');
      const repositoryPath = path.join(directory, 'repo', '.po', 'config.yaml');
      await setPoConfigValue(globalPath, ['projectTrust'], 'ask');
      await setPoConfigValue(repositoryPath, ['projectTrust'], 'ask', { scope: 'repository' });
      expect(mode(globalPath)).toBe(0o600);
      expect(mode(path.dirname(globalPath))).toBe(0o700);
      expect(mode(repositoryPath)).toBe(0o644);
      expect(mode(path.dirname(repositoryPath))).toBe(0o755);
    });
  });
});

describe('writePoConfigValuesAsync concurrency', () => {
  it('queues concurrent read-modify-writes of one file so no edit is lost', async () => {
    fs.writeFileSync(filePath, '# keep\nprojectTrust: ask\n');
    const editors = Array.from({ length: 12 }, (_, index) => `editor-${index} {file}`);
    await Promise.all([
      ...editors.map((command) =>
        setPoConfigValueAsync(env(), filePath, ['editor', 'command'], command, context, { path }),
      ),
      // A rejected edit in the middle of the queue must not stall the writes behind it.
      expect(
        writePoConfigValuesAsync(env(), filePath, [{ keyPath: ['voice', 'engine'], value: 'bogus' }], context, {
          path,
        }),
      ).rejects.toThrow(),
      setPoConfigValueAsync(env(), filePath, ['projectTrust'], 'never', context, { path }),
    ]);
    const output = read();
    expect(output).toContain('# keep');
    const parsed = parsePoConfig(output, filePath);
    expect(parsed.editor?.command).toBe(editors.at(-1));
    expect(parsed.projectTrust).toBe('never');
    expect(siblings()).toEqual([]);
  });
});

it('groups review edits, rejects stale hashes and preserves other features on deletion', async () => {
  const keyPath = ['review', 'features', 'code', 'models'];
  const write = (edits: PoConfigEdit[], expectedHash?: string) =>
    writePoConfigValuesAsync(env(), filePath, edits, context, { path, expectedHash });
  await write(
    [
      { keyPath, value: ['p/m'] },
      { keyPath: ['review', 'features', 'future', 'enabled'], value: false },
    ],
    '',
  );
  await expect(write([{ keyPath, value: [] }], '')).rejects.toThrow();
  expect(parsePoConfig(read(), filePath).review?.features?.code?.models).toEqual(['p/m']);
  await write([{ keyPath, value: [] }]);
  expect(parsePoConfig(read(), filePath).review?.features?.code?.models).toEqual([]);
  await write([{ keyPath, value: undefined }]);
  expect(parsePoConfig(read(), filePath).review?.features?.future).toEqual({ enabled: false });
  expect(parsePoConfig(read(), filePath).review?.features?.code?.models).toBeUndefined();
});
