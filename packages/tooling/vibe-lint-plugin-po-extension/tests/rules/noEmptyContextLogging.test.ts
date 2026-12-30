import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { noEmptyContextLogging } from '../../src/rules/noEmptyContextLogging.js';

describe('no-empty-context-logging', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-no-empty-ctx-log-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  it('flags Effect.runSyncWith(Context.empty())(Effect.log*) and ServiceMap.empty()', () => {
    const file = write(
      'packages/core/po-demo/src/services/runner.ts',
      [
        'import { Context, Effect, ServiceMap } from "effect";',
        'export function report() {',
        "  Effect.runSyncWith(Context.empty())(Effect.logWarning('detached'));",
        "  Effect.runSyncExitWith(Context.empty())(Effect.logError('detached-exit'));",
        "  Effect.runSyncWith(ServiceMap.empty())(Effect.logInfo('detached-sm'));",
        '}',
      ].join('\n'),
    );
    const result = noEmptyContextLogging.check?.(file, root);
    expect(result).toContain('Found 3 detached Effect.log* call(s)');
    expect(result).toContain('lines: 3, 4, 5');
  });

  it('flags bare Effect.runSync(Effect.log*) including annotated logs without provided context', () => {
    const file = write(
      'packages/core/po-demo/src/services/bare.ts',
      [
        'import { Effect } from "effect";',
        'export function emit() {',
        "  Effect.runSync(Effect.logDebug('noisy'));",
        "  Effect.runSync(Effect.logWarning('warn').pipe(Effect.annotateLogs('k', 'v')));",
        '}',
      ].join('\n'),
    );
    const result = noEmptyContextLogging.check?.(file, root);
    expect(result).toContain('Found 2 detached Effect.log* call(s)');
    expect(result).toContain('lines: 3, 4');
  });

  it('allows bound context logging, explicitly provided logger layers, non-log Effect.runSync, and tests', () => {
    const cleanFile = write(
      'packages/core/po-demo/src/services/bound.ts',
      [
        'import { type Context, Effect, type Layer } from "effect";',
        'export function emit(hostContext: Context.Context<never>, loggerLayer: Layer.Layer<never>) {',
        "  Effect.runSyncWith(hostContext)(Effect.logInfo('bound'));",
        "  Effect.runSync(Effect.logWarning('provided').pipe(Effect.provide(loggerLayer)));",
        "  Effect.runSync(Effect.provide(Effect.logError('provided2'), loggerLayer));",
        '  return Effect.runSync(Effect.succeed(42));',
        '}',
      ].join('\n'),
    );
    expect(noEmptyContextLogging.check?.(cleanFile, root)).toBeNull();

    const testFile = write(
      'packages/core/po-demo/src/services/bound.test.ts',
      "Effect.runSync(Effect.logInfo('test only'));\n",
    );
    expect(noEmptyContextLogging.check?.(testFile, root)).toBeNull();
  });
});
