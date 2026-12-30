import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath from 'node:path';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { createHeadlessGrepTool } from '../src/services/grepTool';

describe('grep tool contract', () => {
  it('passes assertToolContract for grep', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-grep-contract-'));
    try {
      const lines = Array.from({ length: 1200 }, (_, i) => `MATCH line ${i + 1}: ${'y'.repeat(80)}`);
      lines.push('MATCH END_OF_GREP_MARKER');
      await writeFile(path.join(cwd, 'haystack.txt'), lines.join('\n'), 'utf8');

      const nodePlatform = createNodePlatform();
      const tool = createHeadlessGrepTool(new NodeExecutionEnv({ cwd }), hostPath, nodePlatform.hostCrypto, {
        kind: 'node',
        spawnExtendedProcess: nodePlatform.spawnExtendedProcess,
        environment: process.env,
      });
      expect(tool.name).toBe('grep');
      const context = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      await assertToolContract(tool, {
        context,
        oversized: {
          args: { pattern: 'MATCH', path: 'haystack.txt' },
          modelBudgetChars: 60 * 1024,
          fullMarker: 'END_OF_GREP_MARKER',
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('caps code-mode output at 2 MiB (1 MiB when bounded) with details.truncation', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-grep-cap-'));
    try {
      const line = 'MATCH ' + 'z'.repeat(1000);
      const content = Array.from({ length: 2400 }, () => line).join('\n');
      await writeFile(path.join(cwd, 'huge.txt'), content, 'utf8');

      const nodePlatform = createNodePlatform();
      const tool = createHeadlessGrepTool(new NodeExecutionEnv({ cwd }), hostPath, nodePlatform.hostCrypto, {
        kind: 'node',
        spawnExtendedProcess: nodePlatform.spawnExtendedProcess,
        environment: process.env,
      });
      const base = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      const codemode = await tool.execute(
        'cm',
        { pattern: 'MATCH', path: 'huge.txt' },
        undefined,
        undefined,
        codemodeToolContext(base),
      );
      const cmText = codemode.content[0]?.type === 'text' ? codemode.content[0].text : '';
      expect(Buffer.byteLength(cmText, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024 + 512);
      expect(Buffer.byteLength(cmText, 'utf8')).toBeGreaterThan(1.5 * 1024 * 1024);
      expect((codemode.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated).toBe(true);

      const bounded = await tool.execute(
        'cm-bounded',
        { pattern: 'MATCH', path: 'huge.txt' },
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
