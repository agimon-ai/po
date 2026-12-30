import { readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { CallToolResult } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import {
  DEFAULT_OUTPUT_MAX_BYTES,
  OUTPUT_GUARD_ENV_VAR,
  type OutputGuardReport,
  OutputGuardService,
  resolveOutputGuardOptions,
} from '../../src/services/OutputGuardService';

function textResult(text: string, extra: Partial<CallToolResult> = {}): CallToolResult {
  return { content: [{ type: 'text', text }], ...extra } as CallToolResult;
}

function reportOf(result: CallToolResult): OutputGuardReport | undefined {
  return result._meta?.['agiflowai/outputGuard'] as OutputGuardReport | undefined;
}

function firstText(result: CallToolResult): string {
  const block = result.content?.[0];
  return block?.type === 'text' ? block.text : '';
}

describe('OutputGuardService', () => {
  const originalEnv = process.env[OUTPUT_GUARD_ENV_VAR];

  beforeEach(() => {
    delete process.env[OUTPUT_GUARD_ENV_VAR];
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env[OUTPUT_GUARD_ENV_VAR];
    } else {
      process.env[OUTPUT_GUARD_ENV_VAR] = originalEnv;
    }
  });

  describe('within limits', () => {
    it('returns the original result untouched', async () => {
      const guard = new OutputGuardService();
      const result = textResult('small output');

      const guarded = await guard.guard(result);

      expect(guarded).toBe(result);
      expect(reportOf(guarded)).toBeUndefined();
    });
  });

  describe('oversized text', () => {
    it('truncates and spills the full payload to an owner-only file', async () => {
      const guard = new OutputGuardService({ host: createNodeProxyHost() });
      const oversized = 'x'.repeat(DEFAULT_OUTPUT_MAX_BYTES + 5000);

      const guarded = await guard.guard(textResult(oversized));
      const report = reportOf(guarded);

      expect(report?.truncated).toBe(true);
      expect(report?.originalBytes).toBe(DEFAULT_OUTPUT_MAX_BYTES + 5000);
      expect(report?.returnedBytes).toBeLessThanOrEqual(DEFAULT_OUTPUT_MAX_BYTES);
      expect(firstText(guarded)).toContain('MCP tool output truncated');

      const spillPath = report?.fullOutputPath;
      expect(spillPath).toBeTruthy();
      if (!spillPath) return;

      await expect(readFile(spillPath, 'utf8')).resolves.toBe(oversized);
      // 0o600: the spill can contain tool output the user would not want world-readable.
      expect(((await stat(spillPath)).mode & 0o777).toString(8)).toBe('600');
    });

    it('reuses one spill directory across truncations', async () => {
      const guard = new OutputGuardService({ host: createNodeProxyHost() });
      const oversized = 'y'.repeat(DEFAULT_OUTPUT_MAX_BYTES + 100);

      const first = reportOf(await guard.guard(textResult(oversized)))?.fullOutputPath;
      const second = reportOf(await guard.guard(textResult(oversized)))?.fullOutputPath;

      expect(first).toBeTruthy();
      expect(second).toBeTruthy();
      // A directory per call would leave one behind for every oversized tool result,
      // and nothing ever removes them.
      expect(dirname(first as string)).toBe(dirname(second as string));
      expect(first).not.toBe(second);
    });

    it('enforces the line cap independently of the byte cap', async () => {
      const guard = new OutputGuardService({ maxLines: 10 });
      const manyLines = Array.from({ length: 500 }, (_, index) => `line ${index}`).join('\n');

      const guarded = await guard.guard(textResult(manyLines));
      const report = reportOf(guarded);

      expect(report?.truncated).toBe(true);
      expect(report?.originalLines).toBe(500);
      expect(report?.returnedLines).toBeLessThanOrEqual(10);
    });

    it('never splits a multi-byte character', async () => {
      const guard = new OutputGuardService({ maxBytes: 200, maxLines: 5000 });
      // Single line of 3-byte characters, so the cut lands mid-character unless handled.
      const guarded = await guard.guard(textResult('☃'.repeat(500)));

      const text = firstText(guarded);
      expect(text).not.toContain('�');
      expect(Buffer.from(text, 'utf8').toString('utf8')).toBe(text);
    });

    it('passes image blocks through untouched', async () => {
      const guard = new OutputGuardService({ maxBytes: 100 });
      const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
      const result = {
        content: [{ type: 'text', text: 'y'.repeat(5000) }, image],
      } as unknown as CallToolResult;

      const guarded = await guard.guard(result);
      const blocks = guarded.content as Array<Record<string, unknown>>;

      expect(blocks).toHaveLength(2);
      expect(blocks[0].type).toBe('text');
      expect(blocks[1]).toEqual(image);
      expect(reportOf(guarded)?.imageBlocksPassedThrough).toBe(1);
    });

    it('preserves isError and existing _meta', async () => {
      const guard = new OutputGuardService({ maxBytes: 100 });
      const result = textResult('z'.repeat(5000), {
        isError: true,
        _meta: { existing: 'kept' },
      });

      const guarded = await guard.guard(result);

      expect(guarded.isError).toBe(true);
      expect(guarded._meta?.existing).toBe('kept');
      expect(reportOf(guarded)?.truncated).toBe(true);
    });
  });

  describe('structuredContent', () => {
    it('leaves small structured content alone', async () => {
      const guard = new OutputGuardService();
      const structuredContent = { rows: [1, 2, 3] };

      const guarded = await guard.guard(textResult('ok', { structuredContent }));

      expect(guarded.structuredContent).toEqual(structuredContent);
    });

    it('summarizes and spills oversized structured content', async () => {
      const guard = new OutputGuardService({ host: createNodeProxyHost(), structuredMaxBytes: 256 });
      const structuredContent = { rows: Array.from({ length: 500 }, (_, i) => ({ i, pad: 'p'.repeat(20) })) };

      const guarded = await guard.guard(textResult('ok', { structuredContent }));
      const summary = guarded.structuredContent as Record<string, unknown>;

      expect(summary.omitted).toBe(true);
      expect(summary.rawBytes).toBeGreaterThan(256);
      expect(summary.fullResultPath).toBeTruthy();

      const spilled = JSON.parse(await readFile(summary.fullResultPath as string, 'utf8'));
      expect(spilled.rows).toHaveLength(500);
    });
  });

  describe('disabling', () => {
    it('returns the result unchanged when disabled by option', async () => {
      const guard = new OutputGuardService({ enabled: false });
      const result = textResult('q'.repeat(DEFAULT_OUTPUT_MAX_BYTES + 1000));

      expect(await guard.guard(result)).toBe(result);
    });

    it('honours the env kill switch', () => {
      const host = createNodeProxyHost();
      process.env[OUTPUT_GUARD_ENV_VAR] = '0';
      expect(new OutputGuardService({ host }).isEnabled()).toBe(false);

      process.env[OUTPUT_GUARD_ENV_VAR] = 'on';
      expect(new OutputGuardService({ host }).isEnabled()).toBe(true);
    });

    it('lets the env kill switch override config that enables the guard', () => {
      process.env[OUTPUT_GUARD_ENV_VAR] = 'off';
      expect(resolveOutputGuardOptions({ maxBytes: 10 }, createNodeProxyHost()).enabled).toBe(false);
    });
  });

  describe('resolveOutputGuardOptions', () => {
    it('treats false as disabled', () => {
      expect(resolveOutputGuardOptions(false, createNodeProxyHost()).enabled).toBe(false);
    });

    it('defaults to enabled when unset', () => {
      expect(resolveOutputGuardOptions(undefined, createNodeProxyHost()).enabled).toBe(true);
    });

    it('passes tuning values through', () => {
      expect(
        resolveOutputGuardOptions({ maxBytes: 10, maxLines: 20, structuredMaxBytes: 30 }, createNodeProxyHost()),
      ).toMatchObject({
        enabled: true,
        maxBytes: 10,
        maxLines: 20,
        structuredMaxBytes: 30,
      });
    });
  });
});
