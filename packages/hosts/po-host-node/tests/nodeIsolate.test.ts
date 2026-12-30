import { describe, expect, it } from 'vitest';

import { createNodeScriptRealm } from '../src/services/nodeIsolate';

describe('Node live script realm', () => {
  it('reports guest globals without sharing additions across runs', () => {
    const guest = createNodeScriptRealm();
    expect(guest.builtins.has('Array')).toBe(true);
    expect(guest.builtins.has('process')).toBe(false);
    guest.defineGlobal('input', 42, true);
    expect(guest.compile('input', 'script.js')()).toBe(42);
    expect(createNodeScriptRealm().compile('typeof input', 'script.js')()).toBe('undefined');
  });

  it('disables dynamic code generation and applies the synchronous watchdog', () => {
    const guest = createNodeScriptRealm();
    expect(guest.compile('Function("return 1")', 'script.js')).toThrow(/code generation/i);
    expect(guest.compile('while (true) {}', 'script.js').bind(null, 20)).toThrow(/timed out/);
  });
});
