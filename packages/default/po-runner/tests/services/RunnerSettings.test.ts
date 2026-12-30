import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseResultPragma } from '../../src/exports/responseEnvelope';
import { RunnerSettingsLoader } from '../../src/services/runnerSettings';

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-settings-'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function writeSettings(contents: string): void {
  const configDirectory = path.join(directory, CONFIG_DIR_NAME);
  fs.mkdirSync(configDirectory, { recursive: true });
  fs.writeFileSync(path.join(configDirectory, 'po-runner.json'), contents);
}

describe('RunnerSettingsLoader', () => {
  let loader: RunnerSettingsLoader;
  beforeEach(() => {
    loader = new RunnerSettingsLoader(createNodePlatform().env(directory), path, CONFIG_DIR_NAME);
  });

  it('reads the documented per-extension config path', async () => {
    writeSettings(JSON.stringify({ maxResultBytes: 32_768, maxResultLines: 300 }));
    expect(await loader.load(directory, true)).toEqual({
      settings: { maxResultBytes: 32_768, maxResultLines: 300 },
      issues: [],
    });
  });

  it('never reads a local config without an admitted filesystem', async () => {
    const shared = new RunnerSettingsLoader(undefined, path, CONFIG_DIR_NAME);
    expect(await shared.load(directory, true)).toEqual({ settings: {}, issues: [] });
    writeSettings(JSON.stringify({ maxResultBytes: 32_768 }));
    expect(await shared.load(directory, true)).toEqual({ settings: {}, issues: [] });
  });

  it('ignores project config entirely when the project is untrusted', async () => {
    writeSettings(JSON.stringify({ maxResultBytes: 32_768 }));
    expect(await loader.load(directory, false)).toEqual({ settings: {}, issues: [] });
  });

  it('returns empty settings when no file exists', async () => {
    expect(await loader.load(directory, true)).toEqual({ settings: {}, issues: [] });
  });

  it('reports a typo rather than silently ignoring it', async () => {
    writeSettings(JSON.stringify({ maxResultByte: 32_768 }));
    const result = await loader.load(directory, true);
    expect(result.settings).toEqual({});
    expect(result.issues).toContain('unknown key maxResultByte');
  });

  it('rejects values that would flood the model context', async () => {
    writeSettings(JSON.stringify({ maxResultBytes: 99_999_999, headRatio: 4 }));
    const result = await loader.load(directory, true);
    expect(result.settings.maxResultBytes).toBe(262_144);
    expect(result.settings.headRatio).toBeUndefined();
    expect(result.issues).toContain('headRatio must be a number above 0 and below 1');
  });

  it('keeps valid custom patterns and reports the broken one', async () => {
    writeSettings(JSON.stringify({ errorPatterns: ['^FEHLER', '([unclosed'] }));
    const result = await loader.load(directory, true);
    expect(result.settings.errorPatterns).toEqual(['^FEHLER']);
    expect(result.issues.some((issue) => issue.includes('not a valid regular expression'))).toBe(true);
  });

  it('rejects non-object documents and invalid count and ratio values', async () => {
    for (const document of [null, [], 'settings']) {
      writeSettings(JSON.stringify(document));
      expect((await loader.load(directory, true)).issues).toEqual(['po-runner.json must contain a JSON object']);
    }

    writeSettings(
      JSON.stringify({
        maxResultBytes: 'large',
        maxResultLines: 1.5,
        errorMaxEntries: 0,
        headRatio: 'half',
        errorBudgetRatio: 1,
      }),
    );
    const result = await loader.load(directory, true);
    expect(result.settings).toEqual({});
    expect(result.issues).toEqual([
      'maxResultBytes must be a positive integer',
      'maxResultLines must be a positive integer',
      'errorMaxEntries must be a positive integer',
      'headRatio must be a number above 0 and below 1',
      'errorBudgetRatio must be a number above 0 and below 1',
    ]);
  });

  it('rejects invalid pattern collections and overlong entries', async () => {
    writeSettings(JSON.stringify({ errorPatterns: [42] }));
    expect((await loader.load(directory, true)).issues).toEqual(['errorPatterns must be an array of strings']);

    writeSettings(JSON.stringify({ errorPatterns: ['x'.repeat(513)] }));
    expect(await loader.load(directory, true)).toEqual({ settings: {}, issues: ['errorPatterns entry is too long'] });
  });

  it('reports unreadable settings separately from a missing file', async () => {
    const configDirectory = path.join(directory, CONFIG_DIR_NAME);
    fs.mkdirSync(path.join(configDirectory, 'po-runner.json'), { recursive: true });

    expect((await loader.load(directory, true)).issues).toEqual(['po-runner.json could not be read']);
  });

  it('reports malformed JSON instead of throwing', async () => {
    writeSettings('{ not json');
    expect((await loader.load(directory, true)).issues).toEqual(['po-runner.json is not valid JSON']);
  });
});

describe('parseResultPragma', () => {
  it('reads a first-line budget override', () => {
    expect(parseResultPragma('# @po: {"maxResultBytes": 32768, "maxResultLines": 300}\nnpm test')).toEqual({
      maxBytes: 32_768,
      maxLines: 300,
    });
  });

  it('accepts the slash comment form', () => {
    expect(parseResultPragma('// @po: {"maxResultLines": 40}\nnpm test')).toEqual({ maxLines: 40 });
  });

  it('ignores a pragma that is not on the first line', () => {
    expect(parseResultPragma('npm test\n# @po: {"maxResultBytes": 32768}')).toEqual({});
  });

  it('ignores malformed or hostile values', () => {
    expect(parseResultPragma('# @po: {oops}\nnpm test')).toEqual({});
    expect(parseResultPragma('# @po: {"maxResultBytes": -1}\nnpm test')).toEqual({});
    expect(parseResultPragma('# @po: [1,2]\nnpm test')).toEqual({});
  });

  it('caps a pragma that asks for more than the context can take', () => {
    expect(parseResultPragma('# @po: {"maxResultBytes": 99999999}\nnpm test')).toEqual({ maxBytes: 262_144 });
  });

  it('leaves an ordinary command alone', () => {
    expect(parseResultPragma('npm test')).toEqual({});
  });
});
