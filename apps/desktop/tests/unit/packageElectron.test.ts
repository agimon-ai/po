import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

const script = new URL('../../scripts/packageElectron.mjs', import.meta.url);
const source = fs
  .readFileSync(script, 'utf8')
  .replace(/^import .*;\n/gm, '')
  .replaceAll('import.meta.url', JSON.stringify(script.href));

function run(args: string[], env: Record<string, string> = {}) {
  const spawnSync = vi.fn((command: string) =>
    command === 'git' ? { status: 0, stdout: 'a'.repeat(40) } : { status: 0 },
  );
  const execute = () =>
    vm.runInNewContext(source, {
      process: { argv: ['node', fileURLToPath(script), ...args], env },
      spawnSync,
      fs: { readFileSync: () => JSON.stringify({ version: '1.2.3' }) },
      path,
      fileURLToPath,
      assertSupportedDesktopTarget: () => 'darwin-arm64',
    });
  return { execute, spawnSync };
}

describe('desktop packaging flavor', () => {
  it('keeps stable packaging identity unchanged', () => {
    const { execute, spawnSync } = run([]);
    execute();
    const args = spawnSync.mock.calls[1] as unknown as [string, string[]];
    expect(args[0]).toBe('npx');
    expect(args[1]).toContain('--publish');
    expect(args[1].some((arg) => arg.startsWith('--config.appId='))).toBe(false);
    expect(args[1].some((arg) => arg.includes('poEnvironment'))).toBe(false);
  });

  it('pins signed test app metadata and separates artifacts', () => {
    const { execute, spawnSync } = run(['--environment=test'], { CSC_NAME: 'Developer ID Application: Test' });
    execute();
    const args = spawnSync.mock.calls[1] as unknown as [string, string[]];
    expect(args[1]).toEqual(
      expect.arrayContaining([
        '--config.appId=ai.agimon.po.test',
        '--config.productName=Po Test',
        '--config.extraMetadata.poEnvironment=test',
        '--config.mac.extendInfo.PoEnvironment=test',
        '--config.directories.output=release-test',
        '--config.forceCodeSigning=true',
        '--config.mac.identity=Test',
      ]),
    );
  });

  it('isolates test artifacts even when an output root is explicitly configured', () => {
    const { execute, spawnSync } = run(['--environment=test'], {
      CSC_NAME: 'Developer ID Application: Test',
      PO_DESKTOP_OUTPUT_DIR: '/release',
    });
    execute();
    const args = spawnSync.mock.calls[1] as unknown as [string, string[]];
    expect(args[1]).toContain('--config.directories.output=/release/test');
    expect(args[1]).not.toContain('--config.directories.output=/release');
    expect(args[1].slice(args[1].indexOf('--publish'), args[1].indexOf('--publish') + 2)).toEqual([
      '--publish',
      'never',
    ]);
  });

  it('refuses test packaging without a signing identity before invoking electron-builder', () => {
    const { execute, spawnSync } = run(['--environment=test']);
    expect(execute).toThrow('CSC_NAME is required');
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown flavors', () => {
    expect(run(['--environment=other']).execute).toThrow('Usage:');
  });
});
