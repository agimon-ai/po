import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  PO_CODEMODE_CATALOG_CONTRACT,
  PO_CODEMODE_CONTRACT,
  PO_CODEMODE_FILES_CONTRACT,
  PO_CODEMODE_FILES_SERVICE,
  PO_CODEMODE_SERVICE,
  type PoCodemodeCatalogEntry,
  type PoCodemodeEntry,
  type PoCodemodeNamespace,
} from '../../../src/exports/codemode';
import * as codemodeExports from '../../../src/exports/codemode';
import {
  PO_SHELL_VARIABLES_CONTRACT,
  PO_SHELL_VARIABLES_SERVICE,
  PO_SUPERVISED_SHELL_CONTRACT,
  PO_SUPERVISED_SHELL_SERVICE,
} from '../../../src/exports/shell';
import * as shellExports from '../../../src/exports/shell';
import { codemodeToolContext, forModel } from '../../../src/exports/toolOutput';
import type { PoHeadlessExecutionContext, PoHeadlessTool } from '../../../src/schemas/headlessSession';

describe('code-mode catalog contract in po-core', () => {
  it('keeps the shared registry id and catalog contract key byte-identical', () => {
    expect(PO_CODEMODE_CATALOG_CONTRACT.key).toBe(PO_CODEMODE_SERVICE);
    expect(PO_CODEMODE_CONTRACT.key).toBe(PO_CODEMODE_CATALOG_CONTRACT.key);
    expect(PO_CODEMODE_SERVICE).toBe('po/codemode');
    expect(PO_CODEMODE_FILES_CONTRACT.key).toBe(PO_CODEMODE_FILES_SERVICE);
    expect(PO_CODEMODE_FILES_SERVICE).toBe('po/codemode-files');
  });

  it('keeps full registry views readable through the catalog view', () => {
    expectTypeOf<PoCodemodeEntry>().toMatchTypeOf<PoCodemodeCatalogEntry>();
    expectTypeOf<PoCodemodeNamespace>().toMatchTypeOf<PoCodemodeCatalogEntry>();
  });

  it('exports only contract values, never functions or arrays', () => {
    for (const value of [...Object.values(codemodeExports), ...Object.values(shellExports)]) {
      expect(typeof value === 'function' || Array.isArray(value)).toBe(false);
    }
  });
});

describe('shell contracts in po-core', () => {
  it('owns the session-scoped shell service ids', () => {
    expect(PO_SHELL_VARIABLES_CONTRACT.key).toBe(PO_SHELL_VARIABLES_SERVICE);
    expect(PO_SHELL_VARIABLES_SERVICE).toBe('po/shell-variables');
    expect(PO_SUPERVISED_SHELL_CONTRACT.key).toBe(PO_SUPERVISED_SHELL_SERVICE);
    expect(PO_SUPERVISED_SHELL_SERVICE).toBe('po/supervised-shell');
    expect(PO_SHELL_VARIABLES_CONTRACT.scope).toBe('session');
    expect(PO_SUPERVISED_SHELL_CONTRACT.scope).toBe('session');
  });
});

describe('invocation stamp', () => {
  const context = { sessionId: 's', cwd: '/', repoRoot: '/', environment: {} } as PoHeadlessExecutionContext;

  it('round-trips through forModel without mutating the direct context', () => {
    const stamped = codemodeToolContext(context);
    expect(forModel(context)).toBe(true);
    expect(forModel(stamped)).toBe(false);
    expect(context.invocation).toBeUndefined();
    expect(Object.isFrozen(stamped.invocation)).toBe(true);
  });

  it('is read only from execution context and never from tool arguments', async () => {
    const seen: (PoHeadlessExecutionContext | undefined)[] = [];
    const tool = {
      name: 'probe',
      execute: async (
        _id: string,
        _args: unknown,
        _signal?: AbortSignal,
        _update?: unknown,
        execution?: PoHeadlessExecutionContext,
      ) => {
        seen.push(execution);
        return { content: [] };
      },
    } as unknown as PoHeadlessTool;
    // Arguments that try to forge the stamp leave the execution context untouched.
    await tool.execute('call', { invocation: { surface: 'codemode' } } as never, undefined, undefined, context);
    await tool.execute('codemode', {} as never, undefined, undefined, context);
    await tool.execute('call', {} as never, undefined, undefined, {
      ...context,
      invocation: Object.freeze({ surface: 'codemode' as const }),
    });
    expect(seen.map((entry) => entry?.invocation)).toEqual([undefined, undefined, { surface: 'codemode' }]);
    expect(Object.isFrozen(seen[2]?.invocation)).toBe(true);
  });
});
