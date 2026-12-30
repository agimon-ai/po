import { describe, expect, it } from 'vitest';

import { mapScriptInspectOutcome } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/scriptInspectApiResult';

const SUMMARY = {
  id: 'bg-1',
  label: '// demo',
  startedAt: '2026-12-07T00:00:00.000Z',
  status: 'running' as const,
  callsCount: 2,
  lastCall: 'logsink.search',
  inspectable: true,
};

describe('mapScriptInspectOutcome', () => {
  it('maps full 200 and unchanged 200 payloads', () => {
    const full = mapScriptInspectOutcome({
      ok: true,
      status: 200,
      data: {
        unchanged: false,
        rev: 3,
        phase: 'live',
        script: SUMMARY,
        code: 'return 1;',
        codeTruncated: false,
        outputTruncated: false,
        calls: [],
        totalCalls: 2,
        omittedCallsCount: 0,
        callsTruncated: false,
        imageCount: 0,
      },
    });
    expect(full.kind).toBe('ok');

    const unchanged = mapScriptInspectOutcome({
      ok: true,
      status: 200,
      data: { unchanged: true, rev: 3, script: SUMMARY },
    });
    expect(unchanged).toEqual({ kind: 'unchanged', rev: 3, script: SUMMARY });
  });

  it('distinguishes 401/403 unauthorized, 404 not-found, 502/503 host-unavailable, status 0 offline, and 500 error', () => {
    expect(mapScriptInspectOutcome({ ok: false, status: 401, error: 'Sign in required' })).toEqual({
      kind: 'unauthorized',
      status: 401,
      message: 'Sign in required',
    });
    expect(mapScriptInspectOutcome({ ok: false, status: 403, error: 'Forbidden' })).toEqual({
      kind: 'unauthorized',
      status: 403,
      message: 'Forbidden',
    });
    expect(mapScriptInspectOutcome({ ok: false, status: 404, error: 'Expired' })).toEqual({
      kind: 'not-found',
      message: 'Expired',
    });
    expect(mapScriptInspectOutcome({ ok: false, status: 502, error: 'Host down' })).toEqual({
      kind: 'host-unavailable',
      status: 502,
      message: 'Host down',
    });
    expect(mapScriptInspectOutcome({ ok: false, status: 503, error: 'Proxy restarting' })).toEqual({
      kind: 'host-unavailable',
      status: 503,
      message: 'Proxy restarting',
    });
    const controller = new AbortController();
    expect(mapScriptInspectOutcome({ ok: false, status: 0, error: '' }, controller.signal)).toMatchObject({
      kind: 'offline',
      aborted: false,
    });
    controller.abort();
    expect(mapScriptInspectOutcome({ ok: false, status: 0, error: '' }, controller.signal)).toEqual({
      kind: 'offline',
      aborted: true,
      message: '',
    });
    expect(mapScriptInspectOutcome({ ok: false, status: 500, error: 'Boom' })).toEqual({
      kind: 'error',
      status: 500,
      message: 'Boom',
    });
    expect(mapScriptInspectOutcome({ ok: true, status: 200, data: { broken: true } }).kind).toBe('error');
  });
});
