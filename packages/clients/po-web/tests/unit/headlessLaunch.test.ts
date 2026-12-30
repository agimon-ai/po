import { describe, expect, it } from 'vitest';

import {
  DEFAULT_HEADLESS_URL,
  headlessArguments,
  headlessEndpoint,
  ownsHeadlessProcess,
} from '../../src/services/headlessLaunch';

describe('headlessLaunch', () => {
  it('owns a headless process only when the caller named neither endpoint nor credential', () => {
    expect(ownsHeadlessProcess({})).toBe(true);
    expect(ownsHeadlessProcess({ headlessUrl: 'http://127.0.0.1:9000' })).toBe(false);
    expect(ownsHeadlessProcess({ headlessToken: 'secret' })).toBe(false);
  });

  it('reads the host and port of the default endpoint', () => {
    expect(headlessEndpoint(DEFAULT_HEADLESS_URL)).toEqual({ host: '127.0.0.1', port: 7534 });
  });

  it('defaults the port from the scheme when the URL omits it', () => {
    expect(headlessEndpoint('http://localhost')).toEqual({ host: 'localhost', port: 80 });
    expect(headlessEndpoint('https://localhost')).toEqual({ host: 'localhost', port: 443 });
  });

  it('rejects an endpoint the proxy cannot reach', () => {
    expect(() => headlessEndpoint('ws://127.0.0.1:7534')).toThrow(/HTTP or HTTPS/);
  });

  it.each(['--max-old-space-size=2048', '--max_old_space_size=2048', '--max-old_space-size 2048'])(
    'preserves an operator heap setting in NODE_OPTIONS: %s',
    (flag) => {
      const plan = { entry: '/runtime/serve.mjs', port: 7534, tokenFile: '/tmp/token' };
      const environment = { NODE_OPTIONS: `--trace-warnings ${flag}` };
      expect(headlessArguments(plan, environment)).toEqual(headlessArguments(plan, {}).slice(1));
      expect(environment.NODE_OPTIONS).toBe(`--trace-warnings ${flag}`);
    },
  );

  it('defaults the heap with unrelated NODE_OPTIONS', () => {
    expect(
      headlessArguments(
        { entry: '/runtime/serve.mjs', port: 7534, tokenFile: '/tmp/token' },
        { NODE_OPTIONS: '--trace-warnings' },
      )[0],
    ).toBe('--max-old-space-size=10240');
  });

  it('starts the headless process on the proxied port without opening a terminal session', () => {
    expect(headlessArguments({ entry: '/runtime/serve.mjs', port: 7534, tokenFile: '/tmp/token' }, {})).toEqual([
      '--max-old-space-size=10240',
      '/runtime/serve.mjs',
      '--auth-token-file',
      '/tmp/token',
      '--no-session',
      '--name',
      'Po Web',
      '--web',
      '7534',
    ]);
  });
});
