import { describe, expect, it } from 'vitest';

import { MAX_INSPECT_RESPONSE_BYTES } from '../../../src/constants/backgroundScripts';
import {
  createScriptInspectHono,
  projectScriptDetail,
  trimUtf8Safe,
  utf8Bytes,
  type ScriptDetailSourceInput,
} from '../../../src/services/scriptInspectApi';

const baseInput = (): ScriptDetailSourceInput => ({
  rev: 3,
  phase: 'live',
  script: {
    id: 'script-1',
    label: '// Crawl docs',
    startedAt: '2026-12-07T00:00:00.000Z',
    status: 'running',
    callsCount: 2,
    lastCall: 'logsink.search',
    inspectable: true,
  },
  code: 'await logsink.search({ query: "timeout" });',
  consoleLines: ['line 1', 'line 2'],
  calls: [
    {
      name: 'logsink.search',
      tool: 'logsink',
      args: { query: 'timeout' },
      ok: true,
      ms: 42,
      result: {
        content: [
          { type: 'text', text: 'found 2 hits' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
      },
    },
  ],
  totalCalls: 2,
  topLevelImageCount: 1,
});

describe('scriptInspectApi and projectScriptDetail', () => {
  it('trims UTF-8 strings safely on code-point boundaries without splitting surrogate pairs', () => {
    const emoji = '😀'.repeat(10); // 40 UTF-8 bytes
    const trimmed = trimUtf8Safe(emoji, 10);
    expect(trimmed.truncated).toBe(true);
    expect(utf8Bytes(trimmed.text)).toBeLessThanOrEqual(10);
    expect(trimmed.text).toBe('😀😀');
  });

  it('strips nested and top-level images, counts imageCount, and preserves allowlisted call summaries', () => {
    const detail = projectScriptDetail(baseInput());
    expect(detail.unchanged).toBe(false);
    expect(detail.imageCount).toBe(2);
    expect(detail.calls).toHaveLength(1);
    expect(detail.calls[0]).toMatchObject({
      name: 'logsink.search',
      resultText: 'found 2 hits',
      imageCount: 1,
    });
    expect(JSON.stringify(detail)).not.toContain('AAAA');
  });

  it('guarantees HTTP 200 <= 196,608 UTF-8 bytes for full-body oversized payloads without mutating inputs', () => {
    const hugeCalls = Array.from({ length: 50 }, (_, index) => ({
      name: `ns.call_${index}`,
      tool: 'ns',
      args: { payload: 'x'.repeat(20_000) },
      ok: true,
      ms: index,
      result: { content: [{ type: 'text' as const, text: 'y'.repeat(20_000) }] },
    }));
    const input: ScriptDetailSourceInput = {
      ...baseInput(),
      phase: 'terminal',
      code: 'const s = "' + 'z'.repeat(250_000) + '";',
      outputText: 'o'.repeat(250_000),
      calls: hugeCalls,
      totalCalls: 64,
    };
    const originalFirstText = (hugeCalls[0]!.result!.content[0] as { text: string }).text.length;
    const detail = projectScriptDetail(input);
    const bytes = utf8Bytes(JSON.stringify(detail));
    expect(bytes).toBeLessThanOrEqual(MAX_INSPECT_RESPONSE_BYTES);
    expect(detail.codeTruncated).toBe(true);
    expect(detail.callsTruncated).toBe(true);
    expect(detail.totalCalls).toBe(64);
    expect((hugeCalls[0]!.result!.content[0] as { text: string }).text.length).toBe(originalFirstText);
  });

  it('guarantees HTTP 200 <= 196,608 UTF-8 bytes even for metadata-only oversized payloads (200 gated approvals + huge failure)', () => {
    const rawApprovals = Array.from({ length: 200 }, (_, index) => ({
      approvalId: `appr-${index}-${'a'.repeat(500)}`,
      name: `browser.click_${index}_${'b'.repeat(500)}`,
      reason: 'r'.repeat(5_000),
    }));
    const rawRejections = Array.from({ length: 120 }, (_, index) => ({
      operation: `shell.run_${index}_${'c'.repeat(500)}`,
      code: 'd'.repeat(500),
      ran: index % 2 === 0,
    }));
    const input: ScriptDetailSourceInput = {
      ...baseInput(),
      phase: 'terminal',
      code: '',
      outputText: '',
      calls: [],
      totalCalls: 0,
      approvals: rawApprovals,
      rejections: rawRejections,
      failure: { kind: 'k'.repeat(500), reason: 'f'.repeat(250_000) },
      logPath: `/tmp/${'p'.repeat(50_000)}.log`,
    };
    const detail = projectScriptDetail(input);
    expect(utf8Bytes(JSON.stringify(detail))).toBeLessThanOrEqual(MAX_INSPECT_RESPONSE_BYTES);
    expect(detail.approvals?.length ?? 0).toBeLessThanOrEqual(20);
    expect(detail.omittedApprovalsCount).toBe(180);
    expect(detail.rejections?.length ?? 0).toBeLessThanOrEqual(20);
    expect(detail.omittedRejectionsCount).toBe(100);
    // Original raw input arrays are untouched (completion delivery stays intact).
    expect(rawApprovals).toHaveLength(200);
    expect(rawRejections).toHaveLength(120);
  });

  it('falls back to minimal bounded response when tight budget cannot hold metadata', () => {
    const detail = projectScriptDetail(
      {
        ...baseInput(),
        code: 'const x = "' + 'a'.repeat(400) + '";',
        consoleLines: ['log '.repeat(100)],
      },
      380,
    );
    expect(utf8Bytes(JSON.stringify(detail))).toBeLessThanOrEqual(450);
    expect(detail.calls).toEqual([]);
    expect(detail.code).toBe('');
    expect(detail.codeTruncated).toBe(true);
  });

  it('sends Cache-Control: no-store on full, unchanged, 400, and 404 responses', async () => {
    const full = projectScriptDetail(baseInput());
    const app = createScriptInspectHono(
      {
        readScriptDetail(sessionId, scriptId, sinceRev) {
          if (sessionId !== 's1' || scriptId !== 'script-1') return undefined;
          if (sinceRev === full.rev) return { unchanged: true, rev: full.rev, script: full.script };
          return full;
        },
      },
      's1',
    );

    const resFull = await app.request('http://po.local/scripts/script-1');
    expect(resFull.status).toBe(200);
    expect(resFull.headers.get('cache-control')).toBe('no-store');
    expect(await resFull.json()).toMatchObject({ unchanged: false, rev: 3 });

    const resUnchanged = await app.request('http://po.local/scripts/script-1?rev=3');
    expect(resUnchanged.status).toBe(200);
    expect(resUnchanged.headers.get('cache-control')).toBe('no-store');
    expect(await resUnchanged.json()).toMatchObject({ unchanged: true, rev: 3 });

    const resBadRev = await app.request('http://po.local/scripts/script-1?rev=-1');
    expect(resBadRev.status).toBe(400);
    expect(resBadRev.headers.get('cache-control')).toBe('no-store');

    const resMissing = await app.request('http://po.local/scripts/missing');
    expect(resMissing.status).toBe(404);
    expect(resMissing.headers.get('cache-control')).toBe('no-store');
  });
});
