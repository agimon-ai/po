import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import type { StyleSystemHost } from '../../src/services/host';
import { createLog, resolveLogLevel } from '../../src/utils/log';
import { createPrint } from '../../src/utils/print';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'style-system-log-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeTestHost(processOverrides: Partial<NonNullable<StyleSystemHost['process']>>): StyleSystemHost {
  const baseHost = createNodeStyleSystemHost();
  return {
    ...baseHost,
    process: {
      cwd: () => process.cwd(),
      env: {},
      ...baseHost.process,
      ...processOverrides,
    },
  };
}

describe('resolveLogLevel', () => {
  it('defaults to info when unset or invalid', () => {
    expect(resolveLogLevel()).toBe('info');
    expect(resolveLogLevel({})).toBe('info');
    expect(resolveLogLevel({ PO_LOG_LEVEL: 'invalid' })).toBe('info');
  });

  it('honors explicit > PO_LOG_LEVEL > LOG_LEVEL precedence', () => {
    expect(resolveLogLevel({ LOG_LEVEL: 'warn' })).toBe('warn');
    expect(resolveLogLevel({ PO_LOG_LEVEL: 'debug', LOG_LEVEL: 'warn' })).toBe('debug');
    expect(resolveLogLevel({ PO_LOG_LEVEL: 'debug', LOG_LEVEL: 'warn' }, 'error')).toBe('error');
  });

  it('normalizes Po and Effect level aliases', () => {
    expect(resolveLogLevel({ PO_LOG_LEVEL: 'WARNING' })).toBe('warn');
    expect(resolveLogLevel({ PO_LOG_LEVEL: 'none' })).toBe('silent');
    expect(resolveLogLevel({ PO_LOG_LEVEL: 'off' })).toBe('silent');
    expect(resolveLogLevel({ PO_LOG_LEVEL: 'all' })).toBe('trace');
  });
});

describe('createLog', () => {
  it('drops debug at default info level and writes info/warn/error to style-system.log', async () => {
    const dir = await makeTempDir();
    const host = makeTestHost({ env: {} });

    const logger = createLog(dir, host);
    logger.debug('hidden-debug-line');
    logger.info('visible-info-line');
    logger.warn('visible-warn-line');
    logger.error('visible-error-line');

    const content = await fs.readFile(path.join(dir, 'style-system.log'), 'utf8');
    expect(content).not.toContain('hidden-debug-line');
    expect(content).toContain('visible-info-line');
    expect(content).toContain('visible-warn-line');
    expect(content).toContain('visible-error-line');
  });

  it('emits debug when PO_LOG_LEVEL=debug is set', async () => {
    const dir = await makeTempDir();
    const host = makeTestHost({ env: { PO_LOG_LEVEL: 'debug' } });

    const logger = createLog(dir, host);
    logger.debug('enabled-debug-line');

    const content = await fs.readFile(path.join(dir, 'style-system.log'), 'utf8');
    expect(content).toContain('enabled-debug-line');
  });
});

describe('createPrint', () => {
  it('writes CLI output to host stdout and errors to host stderr', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const host = makeTestHost({
      writeStdout: (chunk) => stdout.push(chunk),
      writeStderr: (chunk) => stderr.push(chunk),
    });

    const print = createPrint(host);
    print.info('hello');
    print.error('failed:', new Error('boom'));

    expect(stdout.join('')).toContain('hello');
    expect(stderr.join('')).toContain('failed:');
    expect(stderr.join('')).toContain('boom');
  });
});
