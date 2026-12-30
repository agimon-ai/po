import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { effectErrorClass, recommended } from '../../src/index.js';

const tempDirs: string[] = [];

function createFixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-effect-error-class-'));
  tempDirs.push(dir);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('effect-error-class', () => {
  it('is registered as error in recommended with no exemption list', () => {
    expect(recommended.rules['effect-error-class']).toBe('error');
  });

  it('flags a class extending Error directly', () => {
    const root = createFixture({
      'src/dataTypes/failure.ts': 'export class RunFailure extends Error {}',
    });
    const result = effectErrorClass.check?.(path.join(root, 'src/dataTypes/failure.ts'), root);
    expect(result).toContain('Data.TaggedError');
    expect(result).toContain('Schema.TaggedError');
    expect(result).toContain('one props object');
    expect(result).toContain('RunFailure extends Error');
  });

  it('flags a class extending globalThis.TypeError', () => {
    const root = createFixture({
      'src/dataTypes/failure.ts': 'export class BadInput extends globalThis.TypeError {}',
    });
    const result = effectErrorClass.check?.(path.join(root, 'src/dataTypes/failure.ts'), root);
    expect(result).toContain('BadInput extends globalThis.TypeError');
  });

  it('flags a local same-file subclass chain resolving to Error', () => {
    const root = createFixture({
      'src/dataTypes/chain.ts': [
        'export class BaseFailure extends Error {}',
        'export class ChildFailure extends BaseFailure {}',
      ].join('\n'),
    });
    const result = effectErrorClass.check?.(path.join(root, 'src/dataTypes/chain.ts'), root);
    expect(result).toContain('BaseFailure extends Error');
    expect(result).toContain('ChildFailure extends BaseFailure (resolves to Error)');
  });

  it('flags a subclass chain resolving to Error through relative imports and barrels', () => {
    const root = createFixture({
      'src/dataTypes/base/root.ts': 'export class RootFailure extends RangeError {}',
      'src/dataTypes/base/index.ts': "export * from './root.js';",
      'src/dataTypes/child.ts': [
        "import { RootFailure } from './base';",
        'export class ChildFailure extends RootFailure {}',
      ].join('\n'),
    });
    const result = effectErrorClass.check?.(path.join(root, 'src/dataTypes/child.ts'), root);
    expect(result).toContain('ChildFailure extends RootFailure (resolves to RangeError)');
  });

  it('handles cyclic inheritance across files without looping', () => {
    const root = createFixture({
      'src/dataTypes/a.ts': "import { B } from './b.js'; export class A extends B {}",
      'src/dataTypes/b.ts': "import { A } from './a.js'; export class B extends A {}",
    });
    expect(effectErrorClass.check?.(path.join(root, 'src/dataTypes/a.ts'), root)).toBeNull();
  });

  it.each([
    [
      'Data.TaggedError',
      "import { Data } from 'effect'; export class RunFailure extends Data.TaggedError('RunFailure')<{}> {}",
    ],
    [
      'Data.Error parent with child subclass',
      [
        "import { Data } from 'effect';",
        'export class ParentError extends Data.Error<{ readonly _tag: string }> {}',
        'export class ChildError extends ParentError {}',
      ].join('\n'),
    ],
    [
      'Schema.TaggedError',
      "import { Schema } from 'effect'; export class RunFailure extends Schema.TaggedError<RunFailure>()('RunFailure', {}) {}",
    ],
    [
      'Schema.ErrorClass',
      "import { Schema } from 'effect'; export class RunFailure extends Schema.ErrorClass<RunFailure>('RunFailure')({}) {}",
    ],
    [
      'Schema.TaggedErrorClass',
      "import { Schema } from 'effect'; export class RunFailure extends Schema.TaggedErrorClass<RunFailure>()('RunFailure', {}) {}",
    ],
    [
      'aliased effect module import',
      "import { Data as D } from 'effect'; export class RunFailure extends D.TaggedError('RunFailure')<{}> {}",
    ],
    [
      'aliased effect/Data subpath import',
      "import { TaggedError as TE } from 'effect/Data'; export class RunFailure extends TE('RunFailure')<{}> {}",
    ],
    [
      'namespace effect/Schema subpath import',
      "import * as S from 'effect/Schema'; export class RunFailure extends S.TaggedError<RunFailure>()('RunFailure', {}) {}",
    ],
  ])('allows %s', (_label, source) => {
    const root = createFixture({ 'src/dataTypes/ok.ts': source });
    expect(effectErrorClass.check?.(path.join(root, 'src/dataTypes/ok.ts'), root)).toBeNull();
  });

  it('allows a child subclass imported relatively from a Data.Error parent', () => {
    const root = createFixture({
      'src/dataTypes/parent.ts':
        "import { Data } from 'effect'; export class ParentError extends Data.Error<{ readonly _tag: string }> {}",
      'src/dataTypes/child.ts':
        "import { ParentError } from './parent.js'; export class ChildError extends ParentError {}",
    });
    expect(effectErrorClass.check?.(path.join(root, 'src/dataTypes/child.ts'), root)).toBeNull();
  });

  it.each([
    'tests/failure.ts',
    'src/dataTypes/failure.test.ts',
    'src/dataTypes/failure.spec.ts',
    'src/fixtures/failure.ts',
  ])('skips test and fixture file %s', (relativePath) => {
    const root = createFixture({ [relativePath]: 'export class TestFailure extends Error {}' });
    expect(effectErrorClass.check?.(path.join(root, relativePath), root)).toBeNull();
  });
});
