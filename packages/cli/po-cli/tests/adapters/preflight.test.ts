import { createCodemodeRegistry, createCodemodeTools } from '@agimon-ai/po-codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { createNodeIsolate } from '../../src/bin/hostBootstrap';

function fixture() {
  const registry = createCodemodeRegistry();
  const touch = vi.fn();
  registry.register('test', {
    name: 'demo',
    summary: 'Test namespace',
    declarations: "declare const demo: { touch(): void; send(input: { text: string; mode?: 'a' | 'b' }): string; };",
    bind: () => ({ touch, sent: () => 'dynamic result', send: (input: { text: string }) => input.text }),
  });
  const { exec } = createCodemodeTools({ registry, isolate: () => createNodeIsolate() });
  const run = (code: string) =>
    exec.execute('test', { code }, undefined, undefined, {
      sessionId: 'test',
      cwd: '/repo',
    } as PoHeadlessExecutionContext);
  return { run, touch };
}

describe('session script preflight', () => {
  it('only advises about a near match when the dynamic member is present', async () => {
    const { run } = fixture();
    const result = await run('return demo.sent()');
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain('dynamic result');
    expect(JSON.stringify(result.content)).toContain('demo.send(input:');
  });
  it('recognizes guest builtins but rejects host-only globals before effects', async () => {
    const { run, touch } = fixture();
    expect((await run('return Array.isArray([])')).isError).toBeUndefined();
    const result = await run('await demo.touch(); return process');
    expect(JSON.stringify(result.content)).toContain('process is not defined');
    expect(touch).not.toHaveBeenCalled();
  });
  it('catches an unknown global before earlier effects', async () => {
    const { run, touch } = fixture();
    const result = await run('await demo.touch(); return unknownGlobal');
    expect(JSON.stringify(result.content)).toContain('unknownGlobal is not defined');
    expect(touch).not.toHaveBeenCalled();
  });
  it.each([
    'dmeo.send({text:"ok"})',
    'demo.sned({text:"ok"})',
    'demo.send(1)',
    'demo.send({})',
    'demo.send({text:[]})',
    'demo.send({text:1})',
    'demo.send({text:"ok", mode:"c"})',
  ])('rejects %s before an earlier effect', async (call) => {
    const { run, touch } = fixture();
    const result = await run('await demo.touch(); return await ' + call);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('demo.send(input:');
    expect(touch).not.toHaveBeenCalled();
  });
  it.each([
    'globalThis.custom = () => "ok"; return custom()',
    'const value = {text:"ok"}; return demo.send({...value})',
    'const key="send"; return demo[key]({text:"ok"})',
    'const args=[{text:"ok"}]; return demo.send(...args)',
    'const demo={ send: (x:number)=>"ok" }; return demo.send(1)',
    'if (typeof missing !== "undefined") missing(); return "ok"',
  ])('keeps dynamic calls: %s', async (code) => {
    const { run } = fixture();
    const result = await run(code);
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain('ok');
  });
});
