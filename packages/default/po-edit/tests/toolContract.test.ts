import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { formatTaggedLine } from '@agimon-ai/po-hashline';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { createHeadlessEditTool } from '../src/services/editTool';

const hostCrypto = createNodePlatform().hostCrypto;
const host = { paths: path, hostCrypto };
describe('edit tool contract', () => {
  it('passes assertToolContract for edit', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-edit-contract-'));
    try {
      const filePath = path.join(cwd, 'target.txt');
      const initial = 'placeholder\n';
      await writeFile(filePath, initial, 'utf8');
      const hash = computeFileTag(new TextEncoder().encode(initial), hostCrypto);
      const anchor = formatTaggedLine('placeholder', 1).split('|')[0]!;
      const replacement = [
        ...Array.from({ length: 1200 }, (_, i) => `edited line ${i + 1}: ${'e'.repeat(80)}`),
        'END_OF_EDIT_MARKER',
      ].join('\n');

      const tool = createHeadlessEditTool(new NodeExecutionEnv({ cwd }), host, async () => {
        await writeFile(filePath, initial, 'utf8');
      });
      expect(tool.name).toBe('edit');
      const context = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      await assertToolContract(tool, {
        context,
        oversized: {
          args: { path: 'target.txt', hash, edits: [{ from: anchor, to: anchor, content: replacement }] },
          modelBudgetChars: 60 * 1024,
          fullMarker: 'END_OF_EDIT_MARKER',
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('caps code-mode output at 2 MiB (1 MiB when bounded) with details.truncation', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-edit-cap-'));
    try {
      const filePath = path.join(cwd, 'huge.txt');
      const initial = 'placeholder\n';
      await writeFile(filePath, initial, 'utf8');
      const hash = computeFileTag(new TextEncoder().encode(initial), hostCrypto);
      const anchor = formatTaggedLine('placeholder', 1).split('|')[0]!;
      const replacement = Array.from({ length: 2400 }, () => 'e'.repeat(1000)).join('\n');

      const tool = createHeadlessEditTool(new NodeExecutionEnv({ cwd }), host, async () => {
        await writeFile(filePath, initial, 'utf8');
      });
      const base = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;
      const args = { path: 'huge.txt', hash, edits: [{ from: anchor, to: anchor, content: replacement }] };

      const codemode = await tool.execute('cm', args, undefined, undefined, codemodeToolContext(base));
      const cmText = codemode.content[0]?.type === 'text' ? codemode.content[0].text : '';
      expect(Buffer.byteLength(cmText, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024 + 1024);
      expect(Buffer.byteLength(cmText, 'utf8')).toBeGreaterThan(1.5 * 1024 * 1024);
      expect((codemode.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated).toBe(true);

      const bounded = await tool.execute(
        'cm-bounded',
        args,
        undefined,
        undefined,
        codemodeToolContext({ ...base, caller: 'child' }),
      );
      const boundedText = bounded.content[0]?.type === 'text' ? bounded.content[0].text : '';
      expect(Buffer.byteLength(boundedText, 'utf8')).toBeLessThanOrEqual(1 * 1024 * 1024 + 1024);
      expect(Buffer.byteLength(boundedText, 'utf8')).toBeGreaterThan(512 * 1024);
      expect((bounded.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
