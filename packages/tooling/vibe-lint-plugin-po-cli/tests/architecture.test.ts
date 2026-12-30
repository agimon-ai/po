import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { architecture } from '../src/index';
test('rejects opaque root folders and retired package imports', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-cli-rules-'));
  try {
    mkdirSync(join(root, 'src/adapters'), { recursive: true });
    const file = join(root, 'src/adapters/example.ts');
    writeFileSync(file, "import { value } from '@agimon-ai/po-kernel';");
    const result = architecture.check!(file, root);
    expect(result).toContain('Unsupported source folder');
    expect(result).toContain('Removed package');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('accepts the browser-safe dataTypes folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-cli-data-types-'));
  try {
    mkdirSync(join(root, 'src/dataTypes'), { recursive: true });
    const file = join(root, 'src/dataTypes/runErrors.ts');
    writeFileSync(
      file,
      "import { Data } from 'effect';\nexport class RunError extends Data.TaggedError('RunError')<{}> {}\n",
    );
    expect(architecture.check!(file, root) ?? '').not.toContain('Unsupported source folder');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects the retired extension compiler folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-cli-compiler-'));
  try {
    mkdirSync(join(root, 'src/compiler'), { recursive: true });
    const file = join(root, 'src/compiler/index.ts');
    writeFileSync(file, 'export const compile = () => undefined;');
    expect(architecture.check!(file, root)).toContain('Unsupported source folder');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ['builders/server/runtime.ts', '../../cli/server/run'],
  ['composition/state.ts', '../cli/commands/sync'],
])('rejects reverse ownership dependencies from %s', (fileName, reference) => {
  const root = mkdtempSync(join(tmpdir(), 'po-cli-boundary-'));
  try {
    const file = join(root, 'src', fileName);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, `export const load = () => import('${reference}');`);
    expect(architecture.check!(file, root)).toContain('cannot depend');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('allows model service entries and schemas without opening services to command handlers', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-cli-model-'));
  try {
    const service = join(root, 'src/services/sessionRemoval');
    mkdirSync(service, { recursive: true });
    for (const name of ['index.ts', 'schema.ts', 'command.ts']) {
      const file = join(service, name);
      writeFileSync(file, 'export {};');
      if (name === 'command.ts') expect(architecture.check!(file, root)).toContain('Unsupported source folder');
      else expect(architecture.check!(file, root)).toBeNull();
    }
    const entry = join(service, 'index.ts');
    writeFileSync(entry, "import '../../cli/run';");
    expect(architecture.check!(entry, root)).toContain('command handling');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
