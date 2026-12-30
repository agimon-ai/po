import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseServeOptions, serveHelp } from '../../src/services/serveOptions';

beforeEach(() => {
  vi.stubEnv('PO_WEB_CLOUD_KEY', undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('po-web command options', () => {
  it('keeps the no-argument presentation defaults', () => {
    expect(parseServeOptions([])).toEqual({
      port: 7533,
      host: '127.0.0.1',
      assetsDir: undefined,
      headlessUrl: undefined,
      headlessToken: undefined,
      headlessPort: 7534,
      help: false,
      version: false,
    });
  });

  it('accepts the presentation and headless overrides', () => {
    expect(
      parseServeOptions([
        '--port=9999',
        '--host',
        '0.0.0.0',
        '--assets=/tmp/web',
        '--headless-url',
        'http://127.0.0.1:9000',
        '--headless-token=secret',
      ]),
    ).toEqual({
      port: 9999,
      host: '0.0.0.0',
      assetsDir: '/tmp/web',
      headlessUrl: 'http://127.0.0.1:9000',
      headlessToken: 'secret',
      headlessPort: 7534,
      help: false,
      version: false,
    });
  });

  it('rejects unknown flags and bare arguments', () => {
    expect(() => parseServeOptions(['--nope'])).toThrow('Unknown option "--nope".');
    expect(() => parseServeOptions(['-x'])).toThrow('Unknown option "-x".');
    expect(() => parseServeOptions(['serve'])).toThrow('Unknown option "serve".');
    expect(() => parseServeOptions(['--port', '8123', 'extra'])).toThrow('Unknown option "extra".');
  });

  it('rejects an invalid port and missing values', () => {
    expect(() => parseServeOptions(['--port', 'http'])).toThrow('--port expects a port number, received "http".');
    expect(() => parseServeOptions(['--port=123junk'])).toThrow('expects a port number');
    expect(() => parseServeOptions(['--port=70000'])).toThrow('--port expects a port number, received "70000".');
    expect(() => parseServeOptions(['--headless-url'])).toThrow('--headless-url needs a value');
  });

  it.each(['--host=', '--assets=', '--headless-token=', '--host=--port'])(
    'rejects empty or option-shaped values: %s',
    (flag) => {
      expect(() => parseServeOptions([flag])).toThrow('needs a value');
    },
  );

  it('accepts ephemeral ports and option terminators', () => {
    expect(parseServeOptions(['--port=0', '--']).port).toBe(0);
    expect(() => parseServeOptions(['--port=-1'])).toThrow('expects a port number');
  });

  it('recognizes standard help and version flags', () => {
    expect(parseServeOptions(['--help']).help).toBe(true);
    expect(parseServeOptions(['-h']).help).toBe(true);
    expect(parseServeOptions(['--version']).version).toBe(true);
    expect(parseServeOptions(['-v']).version).toBe(true);
    expect(serveHelp()).toContain('Usage: po-web [options]');
    expect(serveHelp()).toContain('--headless-url <url>');
  });
});

describe('po-web --headless-port', () => {
  it('parses the owned headless port and rejects a bad one', () => {
    expect(parseServeOptions(['--headless-port', '7634']).headlessPort).toBe(7634);
    expect(() => parseServeOptions(['--headless-port=x'])).toThrow(
      '--headless-port expects a port number, received "x".',
    );
  });
});

describe('environment launch defaults', () => {
  it('uses the selected home ports without naming any special environment', () => {
    expect(parseServeOptions([], { port: 7633, headlessPort: 7634 })).toMatchObject({ port: 7633, headlessPort: 7634 });
    expect(parseServeOptions([], { port: 7733, headlessPort: 7734 })).toMatchObject({ port: 7733, headlessPort: 7734 });
  });

  it('accepts only a non-empty per-launch cloud key supplied by the launcher', () => {
    expect(parseServeOptions([]).cloudKey).toBeUndefined();
    expect(parseServeOptions([], { cloudKey: '' }).cloudKey).toBeUndefined();
    expect(parseServeOptions([], { cloudKey: 'launch-key' }).cloudKey).toBe('launch-key');
  });

  it('preserves explicit ports, including ephemeral ports', () => {
    expect(parseServeOptions(['--port=0', '--headless-port=9000'], { port: 7633, headlessPort: 7634 })).toMatchObject({
      port: 0,
      headlessPort: 9000,
    });
  });

  it('rejects the removed flag and documents the named home', () => {
    expect(() => parseServeOptions(['--test'])).toThrow('--test was removed. Use --environment test instead.');
    expect(() => parseServeOptions(['--', '--test'])).toThrow('Unknown option');
    expect(serveHelp()).toContain('--environment <name>');
    expect(serveHelp()).toContain('<checkout>/.po/<name>');
  });
});

it('keeps each Commander parse isolated and respects the option boundary', () => {
  expect(parseServeOptions(['--assets-dir', 'build', '--log-level=warn', '-V'])).toMatchObject({
    assetsDir: 'build',
    logLevel: 'warn',
    version: true,
  });
  expect(parseServeOptions([]).version).toBe(false);
  expect(() => parseServeOptions(['--', '-V'])).toThrow('Unknown option');
  expect(() => parseServeOptions(['--', '--help'])).toThrow('Unknown option');
});
