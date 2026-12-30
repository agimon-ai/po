import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mergePoConfigs, parsePoConfig } from '../src/exports/config';
import { PoConfigConflictError, writePoConfigValuesAsync } from '../src/exports/configWriter';

const FILE = '/home/me/.po/config.yaml';
const modesYaml = (body: string) => `modes:\n  planning:\n    modes:\n${body}`;

describe('custom plan modes in config', () => {
  it('parses label, description and a multiline brief', () => {
    const config = parsePoConfig(
      modesYaml(
        '      architecture:\n        label: Architecture\n        description: Compare designs\n        brief: |\n          Line one.\n          Line two.\n',
      ),
      FILE,
    );
    expect(config.modes?.planning?.modes).toEqual({
      architecture: { label: 'Architecture', description: 'Compare designs', brief: 'Line one.\nLine two.' },
    });
  });

  it.each([
    ['a bad id', '      Bad_Id:\n        label: X\n        brief: Y\n', /invalid modes.planning.modes id/],
    ['a built-in id', '      normal:\n        label: X\n        brief: Y\n', /built-in plan mode 'normal'/],
    ['a missing brief', '      arch:\n        label: X\n', /arch.brief/],
    ['a long label', `      arch:\n        label: ${'x'.repeat(49)}\n        brief: Y\n`, /at most 48/],
    ['an unknown entry key', '      arch:\n        label: X\n        brief: Y\n        model: a/b\n', /unsupported/],
  ])('refuses %s', (_name, body, message) => {
    expect(() => parsePoConfig(modesYaml(body), FILE)).toThrow(message);
  });

  it('accepts a custom debug mode now that Debug is not built in', () => {
    const config = parsePoConfig(
      modesYaml('      debug:\n        label: Debug\n        brief: Gather evidence first.\n'),
      FILE,
    );
    expect(config.modes?.planning?.modes?.debug).toEqual({ label: 'Debug', brief: 'Gather evidence first.' });
  });

  it('bounds the brief in UTF-8 bytes, not characters', () => {
    // 3000 characters, 9000 bytes: under a character limit, over the 8 KB byte limit.
    const wide = modesYaml(`      arch:\n        label: X\n        brief: ${'界'.repeat(3000)}\n`);
    const fits = modesYaml(`      arch:\n        label: X\n        brief: ${'界'.repeat(2730)}\n`);
    expect(() => parsePoConfig(wide, FILE)).toThrow(/at most 8192 bytes/);
    expect(parsePoConfig(fits, FILE).modes?.planning?.modes?.arch?.brief).toHaveLength(2730);
  });

  it('reports an unknown entry key instead of throwing when lenient', () => {
    const { config, diagnostics } = parsePoConfig(
      modesYaml('      arch:\n        label: X\n        brief: Y\n        model: a/b\n'),
      FILE,
      { lenient: true },
    );
    expect(config.modes?.planning?.modes?.arch).toEqual({ label: 'X', brief: 'Y' });
    expect(diagnostics.map((entry) => entry.path)).toEqual(['modes.planning.modes.arch.model']);
  });

  it('lets a workspace mode replace the host mode with the same id, whole, and keeps the rest', () => {
    const host = parsePoConfig(
      modesYaml(
        '      arch:\n        label: Host arch\n        description: host\n        brief: host brief\n      review:\n        label: Review\n        brief: review brief\n',
      ),
      FILE,
    );
    const workspace = parsePoConfig(
      modesYaml('      arch:\n        label: Repo arch\n        brief: repo brief\n'),
      '/repo/.po/config.yaml',
    );
    expect(mergePoConfigs(host, workspace).modes?.planning?.modes).toEqual({
      arch: { label: 'Repo arch', brief: 'repo brief' },
      review: { label: 'Review', brief: 'review brief' },
    });
  });
});

describe('writePoConfigValuesAsync expectedHash', () => {
  let directory: string;
  let filePath: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-config-hash-'));
    filePath = path.join(directory, 'config.yaml');
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const write = (label: string, expectedHash: string) =>
    writePoConfigValuesAsync(
      createNodePlatform().env(directory),
      filePath,
      [
        { keyPath: ['modes', 'planning', 'modes', 'arch', 'label'], value: label },
        { keyPath: ['modes', 'planning', 'modes', 'arch', 'brief'], value: 'Brief.' },
      ],
      context,
      { path, expectedHash },
    );

  it('treats an absent file as the empty hash', async () => {
    await write('First', '');
    expect(parsePoConfig(fs.readFileSync(filePath, 'utf8'), filePath).modes?.planning?.modes?.arch?.label).toBe(
      'First',
    );
  });

  it('refuses the second of two writes computed from the same read', async () => {
    fs.writeFileSync(filePath, '# keep me\n');
    const read = hash('# keep me\n');
    const results = await Promise.allSettled([write('Settings page', read), write('planAdmin', read)]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(PoConfigConflictError);
    const text = fs.readFileSync(filePath, 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('Settings page');
    expect(text).not.toContain('planAdmin');
  });

  it('is honoured by the deprecated node:fs writer too', async () => {
    fs.writeFileSync(filePath, '# keep me\n');
    const edits = [{ keyPath: ['editor', 'command'], value: 'vi {file}' }];
    const files = createNodePlatform().env(directory);
    await expect(
      writePoConfigValuesAsync(files, filePath, edits, context, { expectedHash: hash('# stale\n'), path }),
    ).rejects.toBeInstanceOf(PoConfigConflictError);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('# keep me\n');
    await writePoConfigValuesAsync(files, filePath, edits, context, { expectedHash: hash('# keep me\n'), path });
    expect(fs.readFileSync(filePath, 'utf8')).toContain('vi {file}');
  });
});
