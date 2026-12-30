import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { toolOutputOwner } from '../../src/rules/toolOutputOwner.js';

const roots: string[] = [];

function fixture(content: string, relative = 'packages/modes/po-sample/src/services/sampleTool/index.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-output-owner-'));
  roots.push(root);
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return { file, root };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('tool-output-owner', () => {
  it('flags ad-hoc start-only .slice(0, N) cuts in tool result builders', () => {
    const { file, root } = fixture(
      [
        "import type { PoHeadlessToolResult } from '@agimon-ai/po-core';",
        'export function formatResult(output: string): PoHeadlessToolResult {',
        "  return { content: [{ type: 'text', text: output.slice(0, 4000) }], details: {} };",
        '}',
      ].join('\n'),
    );
    expect(toolOutputOwner.check?.(file, root)).toContain('.slice(0, ...)');
  });

  it('flags direct pi-coding-agent truncateHead and truncateTail imports', () => {
    const { file, root } = fixture(
      [
        "import { truncateHead, truncateTail } from '@earendil-works/pi-coding-agent';",
        'export const f = (s: string) => truncateTail(truncateHead(s).content);',
      ].join('\n'),
    );
    const result = toolOutputOwner.check?.(file, root);
    expect(result).toContain('truncateHead/truncateTail');
  });

  it('flags code-mode detection via toolCallId string and regex checks', () => {
    const f1 = fixture(
      [
        "import type { PoHeadlessToolResult } from '@agimon-ai/po-core';",
        'export function run(toolCallId: string): PoHeadlessToolResult {',
        "  const isCodeMode = toolCallId.startsWith('codemode');",
        "  return { content: [{ type: 'text', text: String(isCodeMode) }], details: {} };",
        '}',
      ].join('\n'),
    );
    expect(toolOutputOwner.check?.(f1.file, f1.root)).toContain('toolCallId.startsWith()');

    const f2 = fixture(
      [
        "import type { PoHeadlessToolResult } from '@agimon-ai/po-core';",
        'export function run(toolCallId: string): PoHeadlessToolResult {',
        '  const isCodeMode = /codemode/i.test(toolCallId);',
        "  return { content: [{ type: 'text', text: String(isCodeMode) }], details: {} };",
        '}',
      ].join('\n'),
    );
    expect(toolOutputOwner.check?.(f2.file, f2.root)).toContain('regex.test(toolCallId)');

    const f3 = fixture(
      [
        "import type { PoHeadlessToolResult } from '@agimon-ai/po-core';",
        'export function run(toolCallId: string): PoHeadlessToolResult {',
        "  const isCodeMode = toolCallId === 'codemode';",
        "  return { content: [{ type: 'text', text: String(isCodeMode) }], details: {} };",
        '}',
      ].join('\n'),
    );
    expect(toolOutputOwner.check?.(f3.file, f3.root)).toContain('toolCallId string comparison');
  });

  it('flags unwrapped tool.execute inside a namespace bind(run)', () => {
    const missingCtx = fixture(
      [
        'export const ns = {',
        "  name: 'sample',",
        '  bind(run: { signal: AbortSignal }) {',
        '    return {',
        "      read: (args: unknown) => tool.execute('id', args, run.signal),",
        '    };',
        '  },',
        '};',
      ].join('\n'),
      'packages/modes/po-sample/src/services/sampleNamespace/index.ts',
    );
    expect(toolOutputOwner.check?.(missingCtx.file, missingCtx.root)).toContain('codemodeToolContext');

    const rawCtx = fixture(
      [
        'export const ns = {',
        "  name: 'sample',",
        '  bind(run: { signal: AbortSignal }) {',
        '    return {',
        "      read: (args: unknown) => options.tool.execute('id', args, run.signal, undefined, host.context),",
        '    };',
        '  },',
        '};',
      ].join('\n'),
      'packages/modes/po-sample/src/services/sampleNamespace/index.ts',
    );
    expect(toolOutputOwner.check?.(rawCtx.file, rawCtx.root)).toContain('codemodeToolContext');
  });

  it('allows namespace bind(run) tool.execute when wrapped in codemodeToolContext', () => {
    const inlineStamped = fixture(
      [
        "import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';",
        'export const ns = {',
        "  name: 'sample',",
        '  bind(run: { signal: AbortSignal }) {',
        '    return {',
        "      read: (args: unknown) => options.tool.execute('id', args, run.signal, undefined, codemodeToolContext(host.context)),",
        '    };',
        '  },',
        '};',
      ].join('\n'),
      'packages/modes/po-sample/src/services/sampleNamespace/index.ts',
    );
    expect(toolOutputOwner.check?.(inlineStamped.file, inlineStamped.root)).toBeNull();

    const varStamped = fixture(
      [
        "import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';",
        'export const ns = {',
        "  name: 'sample',",
        '  bind(run: { signal: AbortSignal }) {',
        '    const ctx = codemodeToolContext(host.context);',
        '    return {',
        "      read: (args: unknown) => tool.execute('id', args, run.signal, undefined, ctx),",
        '    };',
        '  },',
        '};',
      ].join('\n'),
      'packages/modes/po-sample/src/services/sampleNamespace/index.ts',
    );
    expect(toolOutputOwner.check?.(varStamped.file, varStamped.root)).toBeNull();
  });

  it('does not flag safety caps named *_SAFETY_*, MAX_CAPTURED_OUTPUT_BYTES, MAX_BUFFER_*, or annotated // safety-cap:', () => {
    const { file, root } = fixture(
      [
        "import type { PoHeadlessToolResult } from '@agimon-ai/po-core';",
        'const SHELL_SAFETY_CAP_CHARS = 2_000_000;',
        'const MAX_CAPTURED_OUTPUT_BYTES = 2_000_000;',
        'const MAX_BUFFER_CHARS = 1_000_000;',
        'export function formatResult(output: string): PoHeadlessToolResult {',
        '  const a = output.slice(0, SHELL_SAFETY_CAP_CHARS);',
        '  const b = a.slice(0, MAX_CAPTURED_OUTPUT_BYTES);',
        '  const c = b.slice(0, MAX_BUFFER_CHARS);',
        '  // safety-cap: hard memory ceiling for raw payload',
        '  const d = c.slice(0, 500_000);',
        '  const e = d.slice(0, 400_000); // safety-cap: inline cap',
        "  return { content: [{ type: 'text', text: e }], details: {} };",
        '}',
      ].join('\n'),
    );
    expect(toolOutputOwner.check?.(file, root)).toBeNull();
  });

  it('does not flag non-text array slices, negative-end trims, or non-tool execute calls', () => {
    const { file, root } = fixture(
      [
        "import type { PoHeadlessToolResult } from '@agimon-ai/po-core';",
        'export const ns = {',
        "  name: 'sample',",
        '  bind(run: { signal: AbortSignal }) {',
        '    return {',
        '      list: (items: string[], text: string): PoHeadlessToolResult => {',
        '        const top = items.slice(0, 20);',
        '        const trimmed = text.slice(0, -1);',
        "        db.execute('SELECT 1');",
        "        return { content: [{ type: 'text', text: top.join(',') + trimmed }], details: {} };",
        '      },',
        '    };',
        '  },',
        '};',
      ].join('\n'),
      'packages/modes/po-sample/src/services/sampleNamespace/index.ts',
    );
    expect(toolOutputOwner.check?.(file, root)).toBeNull();
  });
});
