import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath from 'node:path';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';

const nodeHostCrypto = createNodePlatform().hostCrypto;
import { describe, expect, it } from 'vitest';

import { createHeadlessReadTool } from '../src/services/readTool';

describe('read tool contract', () => {
  it('passes assertToolContract for read', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-read-contract-'));
    try {
      const lines = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}: ${'x'.repeat(80)}`);
      lines.push('END_OF_FILE_MARKER');
      await writeFile(path.join(cwd, 'large.txt'), lines.join('\n'), 'utf8');

      const tool = createHeadlessReadTool(new NodeExecutionEnv({ cwd }), hostPath, nodeHostCrypto);
      expect(tool.name).toBe('read');
      const context = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      await assertToolContract(tool, {
        context,
        oversized: {
          args: { path: 'large.txt' },
          modelBudgetChars: 60 * 1024,
          fullMarker: 'END_OF_FILE_MARKER',
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('caps code-mode output at 2 MiB (1 MiB when bounded) with details.truncation', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-read-cap-'));
    try {
      const line = 'a'.repeat(1000);
      const content = Array.from({ length: 2400 }, () => line).join('\n');
      await writeFile(path.join(cwd, 'huge.txt'), content, 'utf8');

      const tool = createHeadlessReadTool(new NodeExecutionEnv({ cwd }), hostPath, nodeHostCrypto);
      const base = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      const codemode = await tool.execute('cm', { path: 'huge.txt' }, undefined, undefined, codemodeToolContext(base));
      const cmText = codemode.content[0]?.type === 'text' ? codemode.content[0].text : '';
      expect(Buffer.byteLength(cmText, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024 + 512);
      expect(Buffer.byteLength(cmText, 'utf8')).toBeGreaterThan(1.5 * 1024 * 1024);
      expect((codemode.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated).toBe(true);

      const bounded = await tool.execute(
        'cm-bounded',
        { path: 'huge.txt' },
        undefined,
        undefined,
        codemodeToolContext({ ...base, caller: 'child' }),
      );
      const boundedText = bounded.content[0]?.type === 'text' ? bounded.content[0].text : '';
      expect(Buffer.byteLength(boundedText, 'utf8')).toBeLessThanOrEqual(1 * 1024 * 1024 + 512);
      expect(Buffer.byteLength(boundedText, 'utf8')).toBeGreaterThan(512 * 1024);
      expect((bounded.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
