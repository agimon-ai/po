import { spawnSync } from 'node:child_process';

import { expect, test } from 'vitest';

const mock = `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
cp.execFileSync = (file,args,options) => console.log(JSON.stringify([file,args,options.env.GEM_HOME]));
cp.spawnSync = () => { throw new Error('unexpected child'); };
syncBuiltinESMExports();`;
function run(...args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(mock), 'scripts/cli.mjs', ...args],
    { encoding: 'utf8' },
  );
}

test('forwards Expo arguments verbatim and configures local gems for iOS', () => {
  const result = run('ios', '--device', 'My phone', '--', '--help');
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    'expo',
    ['run:ios', '--configuration', 'Release', '--device', 'My phone', '--', '--help'],
    expect.stringContaining('.build/gems'),
  ]);
});
import manifest from '../package.json';
test('informational flags never dispatch native tools', { timeout: 30000 }, () => {
  for (const args of [
    ['--help'],
    ['start', '--port', '9000', '-h'],
    ['ios:setup', '--help'],
    ['ios:testflight', '--help'],
    ['-v'],
    ['build', '-V'],
    ['android:adhoc', '--version'],
  ]) {
    const result = run(...args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    if (['--help', '-h'].includes(args.at(-1)!)) expect(result.stdout).toContain('Examples:');
    else expect(result.stdout.trim()).toBe(manifest.version);
  }
});
