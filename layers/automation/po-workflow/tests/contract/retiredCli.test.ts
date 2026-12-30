import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const packageRoot = resolve(import.meta.dirname, '../..');

// Commands and control paths retired with the standalone CLI. Storage names such as `.workflow-mcp` stay.
const RETIRED = [
  'po-workflow-mcp',
  'launch-process',
  'host-run',
  'close-launcher',
  'describe-run',
  'workflow-mcp doctor',
  'statusFile',
  'resolveWorkflowCliPath',
  'skipLaunch',
  'spawnLaunchCommand',
  'createLaunchScriptCommand',
  'WorkflowLauncherService',
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : [path];
  });
}

describe('the retired workflow CLI', () => {
  it('ships no bin, CLI build entry or source directory', () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
    expect(manifest.bin).toBeUndefined();
    expect(readFileSync(join(packageRoot, 'tsdown.config.ts'), 'utf8')).not.toMatch(/src\/bin\//);
    expect(existsSync(join(packageRoot, 'src', 'bin'))).toBe(false);
  });

  it('leaves no reference to a retired command or control path in source', () => {
    const offenders = [...sourceFiles(join(packageRoot, 'src')), join(packageRoot, 'llms.txt')].flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return RETIRED.filter((term) => text.includes(term)).map((term) => `${relative(packageRoot, file)}: ${term}`);
    });
    expect(offenders).toEqual([]);
  });
});
