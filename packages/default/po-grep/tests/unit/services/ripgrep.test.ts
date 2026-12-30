import { EventEmitter } from 'node:events';
import paths from 'node:path';

import { HostRuntime, type PoExtendedProcessSpawner, type PoHostRuntimeService } from '@agimon-ai/po-contract';
import { memoryDiagnosticAttributes } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { argumentsFor, limitMatches, ripgrepEffect, runRipgrep } from '../../../src/services/ripgrep';

const spawnExtendedProcess = vi.fn<PoExtendedProcessSpawner>();
const testEnv: Readonly<Record<string, string | undefined>> = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const hostRuntime: PoHostRuntimeService = {
  kind: 'node',
  spawnExtendedProcess,
  environment: testEnv,
};
afterEach(() => vi.resetAllMocks());

function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    exitCode: null,
    signalCode: null,
    stdin: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(() => true),
  });
  spawnExtendedProcess.mockReturnValue(child as never);
  return child;
}

const request = { paths, params: { pattern: 'needle' }, cwd: '/repo', signal: undefined, hostRuntime };

describe('runRipgrep collection', () => {
  it('caps stdout by bytes, kills once and accepts the cap termination', async () => {
    const child = childProcess();
    const before = memoryDiagnosticAttributes();
    const result = runRipgrep({ ...request, params: { pattern: 'canary-pattern' }, cwd: '/private/canary-path' });
    child.stdout.emit('data', Buffer.from('a.ts:1:'));
    child.stdout.emit('data', Buffer.alloc(8 * 1024 * 1024, 'x'));
    child.stdout.emit('data', Buffer.from('ignored'));
    child.stderr.emit('data', Buffer.from('ignored'));
    child.emit('close', null);
    const output = await result;
    expect(Buffer.byteLength(output.content[0]?.text ?? '')).toBe(8 * 1024 * 1024);
    expect(output.details?.truncated).toBe(true);
    const attributes = memoryDiagnosticAttributes();
    expect(attributes.ripgrep_collected_bytes).toBe(before.ripgrep_collected_bytes! + 8 * 1024 * 1024);
    expect(attributes.ripgrep_truncations).toBe(before.ripgrep_truncations! + 1);
    expect(Object.values(attributes).every((value) => typeof value === 'number')).toBe(true);
    expect(JSON.stringify(attributes)).not.toMatch(/canary-pattern|canary-path/u);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(spawnExtendedProcess).toHaveBeenCalledWith(
      'rg',
      expect.any(Array),
      expect.objectContaining({ cwd: '/private/canary-path', env: testEnv, stdio: ['ignore', 'pipe', 'pipe'] }),
    );
  });

  it('caps stderr at 64 KiB and preserves stdout as a truncated result', async () => {
    const child = childProcess();
    const result = runRipgrep(request);
    child.stdout.emit('data', Buffer.from('a.ts:1:needle\n'));
    child.stderr.emit('data', Buffer.alloc(64 * 1024 - 1, 'x'));
    expect(child.kill).not.toHaveBeenCalled();
    child.stderr.emit('data', Buffer.from('xx'));
    child.emit('close', 2);
    await expect(result).resolves.toMatchObject({
      content: [{ text: 'a.ts:1:needle' }],
      details: { truncated: true },
    });
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('forces a capped process to close if it ignores termination', async () => {
    vi.useFakeTimers();
    try {
      const child = childProcess();
      const result = runRipgrep(request);
      child.stderr.emit('data', Buffer.alloc(64 * 1024));
      vi.advanceTimersByTime(500);
      expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      child.emit('close', null);
      await expect(result).resolves.toMatchObject({ details: { truncated: true } });
      expect(child.eventNames()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('decodes UTF-8 across chunks without corrupting normal output', async () => {
    const child = childProcess();
    const result = runRipgrep(request);
    const bytes = Buffer.from('a.ts:1:é\n');
    child.stdout.emit('data', bytes.subarray(0, 8));
    child.stdout.emit('data', bytes.subarray(8));
    child.emit('close', 0);
    await expect(result).resolves.toEqual({ content: [{ type: 'text', text: 'a.ts:1:é' }] });
  });

  it('still rejects actual errors and cancellation', async () => {
    const child = childProcess();
    const result = runRipgrep(request);
    child.stderr.emit('data', Buffer.from('invalid regex'));
    child.emit('close', 2);
    await expect(result).rejects.toThrow('invalid regex');
    const controller = new AbortController();
    const aborted = runRipgrep({ ...request, signal: controller.signal });
    controller.abort();
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith('SIGKILL'));
    expect(child.stdout.listenerCount('data')).toBe(0);
    expect(child.stderr.listenerCount('data')).toBe(0);
    child.emit('close', null);
    await expect(aborted).rejects.toThrow('Operation aborted');
    expect(child.eventNames()).toEqual([]);
  });

  it('resolves HostRuntime from Effect context and fails cleanly when unavailable', async () => {
    const child = childProcess();
    const effectPromise = Effect.runPromise(
      ripgrepEffect({ paths, params: { pattern: 'needle' }, cwd: '/repo', signal: undefined }).pipe(
        Effect.provideService(HostRuntime, hostRuntime),
      ),
    );
    child.stdout.emit('data', Buffer.from('a.ts:1:needle\n'));
    child.emit('close', 0);
    await expect(effectPromise).resolves.toEqual({ content: [{ type: 'text', text: 'a.ts:1:needle' }] });

    await expect(runRipgrep({ paths, params: { pattern: 'needle' }, cwd: '/repo', signal: undefined })).rejects.toThrow(
      'Host runtime cannot spawn ripgrep.',
    );
    await expect(
      runRipgrep({
        paths,
        params: { pattern: 'needle' },
        cwd: '/repo',
        signal: undefined,
        hostRuntime: { kind: 'node', spawnExtendedProcess },
      }),
    ).rejects.toThrow('Host runtime environment is unavailable.');
  });
});

describe('argumentsFor', () => {
  it('always asks ripgrep for parseable output', () => {
    expect(argumentsFor({ pattern: 'needle' }, '/repo', paths)).toEqual([
      '--color',
      'never',
      '--no-heading',
      '--with-filename',
      '--line-number',
      '--',
      'needle',
      '/repo',
    ]);
  });

  it('adds a flag only for the options the caller set', () => {
    const args = argumentsFor(
      { pattern: 'needle', ignoreCase: true, literal: true, context: 2, glob: '*.ts', path: 'src' },
      '/repo',
      paths,
    );
    expect(args).toContain('--ignore-case');
    expect(args).toContain('--fixed-strings');
    expect(args.slice(args.indexOf('--context'), args.indexOf('--context') + 2)).toEqual(['--context', '2']);
    expect(args.slice(args.indexOf('--glob'), args.indexOf('--glob') + 2)).toEqual(['--glob', '*.ts']);
    // The pattern is last but one so a leading dash cannot be read as a flag.
    expect(args.slice(-3)).toEqual(['--', 'needle', '/repo/src']);
  });

  it('never leaves the target empty, which ripgrep would read as stdin', () => {
    expect(argumentsFor({ pattern: 'needle', path: '.' }, '/repo', paths).at(-1)).toBe('/repo');
  });
});

describe('limitMatches', () => {
  const output = ['a.ts:1:one', 'a.ts-2-context', 'b.ts:3:two', 'c.ts:4:three'].join('\n');

  it('returns everything when no limit is asked for', () => {
    expect(limitMatches(output, undefined)).toBe(output);
  });

  it('counts matches, not lines, and keeps the context around the ones it kept', () => {
    // The context line carries no :<line>: marker, so it is not a match and
    // must survive a limit that the match after it does not.
    expect(limitMatches(output, 2)).toBe(['a.ts:1:one', 'a.ts-2-context', 'b.ts:3:two'].join('\n'));
  });

  it('drops every match at a limit of zero but still returns context', () => {
    expect(limitMatches(output, 0)).toBe('a.ts-2-context');
  });

  it('trims the trailing newline ripgrep leaves behind', () => {
    expect(limitMatches('a.ts:1:one\n', 5)).toBe('a.ts:1:one');
  });
});
