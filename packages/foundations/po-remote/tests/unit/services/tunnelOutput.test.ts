import { describe, expect, it } from 'vitest';

import {
  describeTunnelFailure,
  extractTailcatAddress,
  expandTunnelPaths,
  extractTunnelUrl,
  mentionsRegisteredConnection,
  redactTailcat,
  tailcatArgs,
  tunnelArgs,
  tunnelTarget,
} from '../../../src/services/tunnelOutput';

describe('tailcat arguments and output', () => {
  const key = `nodekey:${'0f'.repeat(32)}`;

  it('serves only the gateway port and never an empty allowlist', () => {
    expect(tailcatArgs(4912, [key], '/k.json')).toEqual([
      '--json',
      '--key=/k.json',
      'serve',
      `--allow=${key}`,
      '80:127.0.0.1:4912',
    ]);
    // Tailcat reads an empty --allow as everyone; no trusted key must mean nobody.
    expect(tailcatArgs(4912, [], '/k.json')).toContain('--allow=none');
    expect(tailcatArgs(4912, [], '/k.json').some((arg) => arg === '--allow=' || arg === '--allow')).toBe(false);
  });

  it('refuses every dangerous service or target as an allowlist entry or port', () => {
    for (const entry of ['all', 'ssh', 'no-auth-ssh', 'exec', 'files', 'exit-node', '', 'unix:/tmp/x', `${key},all`])
      expect(() => tailcatArgs(4912, [entry], '/k.json')).toThrow();
    for (const port of [0, -1, 65_536, Number.NaN, 1.5]) expect(() => tailcatArgs(port, [key], '/k.json')).toThrow();
  });

  it('reads the address only from the JSON line and redacts it everywhere else', () => {
    const address = `tc${'x'.repeat(30)}`;
    expect(extractTailcatAddress(`noise\n${JSON.stringify({ listenAddr: address })}\n`)).toBe(address);
    expect(extractTailcatAddress(JSON.stringify({ listenAddr: 'https://evil.example' }))).toBeUndefined();
    expect(redactTailcat(`serving at ${address} now`)).toBe('serving at tc[redacted] now');
  });
});

describe('cloudflared output and arguments', () => {
  it('builds quick and named commands with the flags on their owning subcommands', () => {
    expect(tunnelTarget(4912)).toBe('http://127.0.0.1:4912');
    expect(tunnelArgs({ kind: 'quick' }, 4912)).toEqual([
      'tunnel',
      '--no-autoupdate',
      '--url',
      'http://127.0.0.1:4912',
    ]);
    expect(tunnelArgs({ kind: 'named', hostname: 'remote.example.com' }, 4912)).toEqual([
      'tunnel',
      '--no-autoupdate',
      '--url',
      'http://127.0.0.1:4912',
      'run',
    ]);
    expect(
      tunnelArgs(
        { kind: 'named', hostname: 'remote.example.com', name: 'home', configFile: '/config' },
        4912,
        '/token',
      ),
    ).toEqual([
      'tunnel',
      '--no-autoupdate',
      '--config',
      '/config',
      '--url',
      'http://127.0.0.1:4912',
      'run',
      '--token-file',
      '/token',
      'home',
    ]);
    expect(tunnelArgs({ kind: 'named', hostname: 'remote.example.com' }, 4912, '')).not.toContain('--token-file');
  });

  it('expands a leading ~ in named tunnel file paths only', () => {
    expect(
      expandTunnelPaths(
        { kind: 'named', hostname: 'r.example.com', configFile: '~/.cloudflared/po.yml', tokenFile: '/abs/t' },
        '/home/me',
      ),
    ).toEqual({
      kind: 'named',
      hostname: 'r.example.com',
      configFile: '/home/me/.cloudflared/po.yml',
      tokenFile: '/abs/t',
    });
    expect(expandTunnelPaths({ kind: 'named', hostname: 'r.example.com', configFile: '~x/a' }, '/home/me')).toEqual({
      kind: 'named',
      hostname: 'r.example.com',
      configFile: '~x/a',
    });
  });
  it('accepts only a complete trycloudflare origin and a registered connection', () => {
    expect(extractTunnelUrl('Visit HTTPS://AbC.trycloudflare.com/pair')).toBe('https://abc.trycloudflare.com');
    expect(extractTunnelUrl('https://evil.trycloudflare.com.attacker.tld')).toBeUndefined();
    expect(extractTunnelUrl('https://evil.trycloudflare.com-other')).toBeUndefined();
    expect(extractTunnelUrl('unrelated output')).toBeUndefined();
    expect(mentionsRegisteredConnection('Registered tunnel connection')).toBe(true);
    expect(mentionsRegisteredConnection('Connection 1 registered')).toBe(true);
    expect(mentionsRegisteredConnection('waiting for connection')).toBe(false);
  });

  it('describes each launch failure', () => {
    for (const failure of ['not_installed', 'spawn_failed', 'timeout', 'self_test_failed', 'exited'] as const) {
      expect(describeTunnelFailure(failure)).toBeTruthy();
    }
  });
});
