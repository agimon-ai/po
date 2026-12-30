import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { poRuntimeDirectory } from '@agimon-ai/po-core/runtimePiSettings';
import { describe, expect, it } from 'vitest';

import { apiExportHelp, runApiExport } from '../../src/cli/commands/api-export';
import { syncHelp } from '../../src/cli/help';
import { loadCliLocale } from '../../src/cli/locale';
import { commandHelp } from '../../src/cli/program';

/** A runtime directory holding a small stub po-lang-zh. */
async function homeWithChinesePack(): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'po-cli-locale-'));
  const pack = path.join(poRuntimeDirectory(home, { HOME: home }, path), 'node_modules/@agimon-ai/po-lang-zh');
  await mkdir(pack, { recursive: true });
  await writeFile(
    path.join(pack, 'package.json'),
    JSON.stringify({ name: '@agimon-ai/po-lang-zh', type: 'module', exports: { './cli': './cli.mjs' } }),
  );
  await writeFile(path.join(pack, 'cli.mjs'), `export const locale = 'zh-CN';\n`);
  return home;
}

describe('CLI locale', () => {
  it('stays English for English, POSIX and missing packs, then uses an installed pack', async () => {
    const english = syncHelp();
    const englishApiExport = apiExportHelp();
    const home = await homeWithChinesePack();

    await loadCliLocale({ LANG: 'en_AU.UTF-8' }, home);
    await loadCliLocale({ LC_ALL: 'C', LANG: 'zh_CN.UTF-8' }, home);
    await loadCliLocale({ LANG: 'fr_FR.UTF-8' }, home);
    expect(syncHelp()).toBe(english);

    await loadCliLocale({ LANG: 'zh_CN.UTF-8' }, home);
    expect(stripVTControlCharacters(syncHelp())).toMatch(/^用法：po sync /u);
    expect(stripVTControlCharacters(apiExportHelp())).toMatch(/^用法：po api-export /u);
    expect(stripVTControlCharacters(apiExportHelp())).toContain('--out <directory>');
    expect(commandHelp('sync')).toContain('--prepare-server');
    expect(stripVTControlCharacters(commandHelp('version'))).toContain('用法：po version');
    await expect(runApiExport(['api-export', '--other'])).rejects.toThrow('未知的 api-export 参数：--other');

    await loadCliLocale({ PO_LANG: 'en', LANG: 'zh_CN.UTF-8' }, home);
    expect(syncHelp()).toBe(english);
    expect(apiExportHelp()).toBe(englishApiExport);
  });
});
