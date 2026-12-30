import {
  PO_CODEMODE_CATALOG_CONTRACT,
  PO_CODEMODE_CONTRACT,
  PO_CODEMODE_FILES_CONTRACT,
  PO_CODEMODE_SERVICE,
} from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { PO_SHELL_VARIABLES_CONTRACT, PO_SUPERVISED_SHELL_CONTRACT } from '@agimon-ai/po-core/shell';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { describe, expect, it } from 'vitest';

import { assertCodemodeNamespaceName, codemodeGuide } from '../../src/services/codemodePolicy';

describe('code-mode contracts in po-codemode', () => {
  it('keeps the shared registry id and every service id byte-identical', () => {
    expect(PO_CODEMODE_CONTRACT.key).toBe(PO_CODEMODE_SERVICE);
    expect(PO_CODEMODE_CATALOG_CONTRACT.key).toBe(PO_CODEMODE_SERVICE);
    expect(PO_CODEMODE_SERVICE).toBe('po/codemode');
    expect(PO_CODEMODE_FILES_CONTRACT.key).toBe('po/codemode-files');
    expect(PO_SHELL_VARIABLES_CONTRACT.key).toBe('po/shell-variables');
    expect(PO_SUPERVISED_SHELL_CONTRACT.key).toBe('po/supervised-shell');
  });

  it('keeps the pure helpers', () => {
    expect(codemodeGuide({ name: 'webSearch' })).toBe('codemode-how-to-web-search');
    expect(codemodeGuide({ name: 'files', guide: 'custom' })).toBe('custom');
    expect(() => assertCodemodeNamespaceName('files')).not.toThrow();
    expect(() => assertCodemodeNamespaceName('console')).toThrow(/reserved/u);
    expect(() => assertCodemodeNamespaceName('Bad-name')).toThrow(/must match/u);
  });
});

describe('codemodeToolContext', () => {
  const context = { sessionId: 's', cwd: '/', repoRoot: '/', environment: {} } as PoHeadlessExecutionContext;

  it('stamps invocation without mutating the source context and never reads from tool arguments', async () => {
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
    await tool.execute('call', { invocation: { surface: 'codemode' } } as never, undefined, undefined, context);
    await tool.execute('codemode', {} as never, undefined, undefined, context);
    await tool.execute('call', {} as never, undefined, undefined, codemodeToolContext(context));
    expect(context.invocation).toBeUndefined();
    expect(seen.map((entry) => entry?.invocation)).toEqual([undefined, undefined, { surface: 'codemode' }]);
    expect(Object.isFrozen(seen[2]?.invocation)).toBe(true);
  });
});
