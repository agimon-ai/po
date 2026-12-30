import { describe, expect, it } from 'vitest';

import {
  allowMcpAppNavigation,
  createMcpAppMessageGate,
  declaresFrameDomains,
  isMcpAppLink,
  MCP_APP_METHODS,
  parseMcpAppMessage,
} from '../src/components/richActivity/mcpAppBridge';

const token = 'per-mount-secret';
const ready = JSON.stringify({ token, type: 'ready' });
const request = (id: number) =>
  JSON.stringify({ token, type: 'request', id, method: 'callTool', input: { name: 'allowed', arguments: {} } });

describe('native MCP App bridge', () => {
  it('accepts only exact typed envelopes, matching token, bounded UTF-8', () => {
    expect(parseMcpAppMessage(ready, token)?.type).toBe('ready');
    for (const input of [
      ready,
      '{',
      JSON.stringify({ token, type: 'unknown' }),
      JSON.stringify({ token, type: 'ready', leaseId: 'forged' }),
      JSON.stringify({ token, type: 'fail', message: 'é'.repeat(40000) }),
    ]) {
      expect(parseMcpAppMessage(input, 'other-mount')).toBeUndefined();
    }
    expect(parseMcpAppMessage(JSON.stringify({ token, type: 'ready', extra: true }), token)).toBeUndefined();
    expect(
      parseMcpAppMessage(JSON.stringify({ token, type: 'fail', message: 'é'.repeat(40000) }), token),
    ).toBeUndefined();
    expect(parseMcpAppMessage(JSON.stringify({ token, type: 'resize', height: 5000 }), token)).toEqual({
      token,
      type: 'resize',
      height: 1200,
    });
  });
  it('never accepts a server method or lease from the browser', () => {
    expect(MCP_APP_METHODS).toEqual({
      callTool: 'mcp.apps.callTool',
      setState: 'mcp.apps.setState',
      followUp: 'mcp.apps.followUp',
      close: 'mcp.apps.close',
    });
    const base = JSON.parse(request(1));
    for (const change of [
      { method: 'mcp.apps.activate' },
      { input: { name: 'x', arguments: {}, leaseId: 'forged' } },
      { id: 0 },
      { input: [] },
    ]) {
      expect(parseMcpAppMessage(JSON.stringify({ ...base, ...change }), token)).toBeUndefined();
    }
  });
  it('drops one invalid message and revokes on the second', () => {
    const gate = createMcpAppMessageGate(token);
    expect(gate.accept('{}')).toEqual({ revoke: false });
    expect(gate.accept('{}')).toEqual({ revoke: true });
    expect(gate.accept(ready).message).toBeUndefined();
  });
  it('bounds rate and pending requests, ignores stale replies after disposal', () => {
    let time = 0;
    const gate = createMcpAppMessageGate(token, () => time);
    for (let i = 0; i < 128; i++) expect(gate.accept(ready).revoke).toBe(false);
    time = 1000;
    expect(gate.accept(ready).revoke).toBe(false);
    for (let i = 1; i <= 16; i++) expect(gate.accept(request(i)).revoke).toBe(false);
    expect(gate.finish(1)).toBe(true);
    expect(gate.accept(request(17)).revoke).toBe(false);
    expect(gate.accept(request(18)).revoke).toBe(true);
    expect(gate.finish(2)).toBe(false);
    gate.dispose();
    expect(gate.accept(ready).revoke).toBe(true);
    const rate = createMcpAppMessageGate(token);
    for (let i = 0; i < 128; i++) rate.accept(ready);
    expect(rate.accept(ready).revoke).toBe(true);
  });
  it('revokes duplicate pending ids', () => {
    const gate = createMcpAppMessageGate(token);
    gate.accept(request(1));
    expect(gate.accept(request(1)).revoke).toBe(true);
  });
  it('uses standard CSP precedence and conservative frame-domain detection', () => {
    expect(declaresFrameDomains({ 'openai/widgetCSP': { frame_domains: ['https://example.com'] } })).toBe(true);
    for (const csp of [{}, { frameDomains: [] }, null, { frameDomains: [1] }]) {
      expect(
        declaresFrameDomains({ ui: { csp }, 'openai/widgetCSP': { frame_domains: ['https://example.com'] } }),
      ).toBe(false);
    }
    expect(declaresFrameDomains({ ui: { csp: { frameDomains: ['https://example.com'] } } })).toBe(true);
  });
  it('allows only about top frames, with the approved iOS nested frame exception', () => {
    expect(allowMcpAppNavigation('about:blank', true, 'android', false)).toBe(true);
    expect(allowMcpAppNavigation('about:srcdoc', true, 'ios', false)).toBe(true);
    expect(allowMcpAppNavigation('https://example.com', true, 'ios', true)).toBe(false);
    expect(allowMcpAppNavigation('https://example.com', false, 'ios', true)).toBe(true);
    expect(allowMcpAppNavigation('https://example.com', false, 'ios', false)).toBe(false);
    expect(allowMcpAppNavigation('https://example.com', false, 'android', true)).toBe(false);
    for (const url of ['javascript:alert(1)', 'file:///tmp/a', 'https://user:secret@example.com', 'http://example.com'])
      expect(isMcpAppLink(url)).toBe(false);
  });
});
