import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { registerEnvConformance } from '@agimon-ai/po-agent/testing';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { afterAll, describe, expect, it } from 'vitest';

import { NodeExecutionEnv } from '../src/services/envNode';

/**
 * Phase 0 baseline: the Env `{ ok, value/error }` failure payloads that tools and plugins see today.
 * The Effect migration keeps these shapes (plan boundary matrix: Pi tool/command and Env).
 */
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-env-baseline-'));
const env = new NodeExecutionEnv({ cwd });
const aborted = withAbortSignal(AbortSignal.abort(), BACKGROUND_CONTEXT);

afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));

function failure(result: { ok: boolean; error?: { name: string; code: string; message: string; path?: string } }) {
  if (result.ok || !result.error) throw new Error('expected a failed result');
  const { name, code, message, path: errorPath } = result.error;
  return { name, code, message, path: errorPath };
}

describe('Env failure payload baseline', () => {
  it('resolves a malformed file URL as an ordinary path without throwing', async () => {
    const malformed = 'file:///bad%ZZ';
    expect(await env.absolutePath(malformed, BACKGROUND_CONTEXT)).toMatchObject({
      ok: true,
      value: path.resolve(cwd, malformed),
    });
  });
  it('missing file is a not_found FileError naming the resolved path', async () => {
    const result = await env.readTextFile('missing.txt', BACKGROUND_CONTEXT);
    expect(failure(result)).toMatchObject({
      name: 'FileError',
      code: 'not_found',
      path: path.join(cwd, 'missing.txt'),
    });
  });

  it('reading a directory is an is_directory FileError', async () => {
    expect(failure(await env.readTextFile('.', BACKGROUND_CONTEXT))).toMatchObject({
      name: 'FileError',
      code: 'is_directory',
    });
  });

  it('a pre-aborted context fails file reads with code aborted', async () => {
    expect(failure(await env.readTextFile('missing.txt', aborted))).toMatchObject({
      name: 'FileError',
      code: 'aborted',
    });
  });

  it('a pre-aborted context fails exec with ExecutionError aborted', async () => {
    expect(failure(await env.exec('true', undefined, aborted))).toEqual({
      name: 'ExecutionError',
      code: 'aborted',
      message: 'aborted',
      path: undefined,
    });
  });

  it('a timed-out command is an ExecutionError timeout', async () => {
    expect(failure(await env.exec('sleep 5', { timeout: 0.1 }, BACKGROUND_CONTEXT))).toMatchObject({
      name: 'ExecutionError',
      code: 'timeout',
    });
  });

  it('a non-zero exit is a successful result carrying the exit code, not an error', async () => {
    const result = await env.exec('exit 3', undefined, BACKGROUND_CONTEXT);
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.exitCode).toBe(3);
  });
});

registerEnvConformance({ describe, expect, it }, 'NodeExecutionEnv', async (use) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-env-conformance-'));
  try {
    await use(new NodeExecutionEnv({ cwd: root }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('keeps the injected promise facade anchored and rejects unsupported mutation options before writing', async () => {
  const api = createStandardFileSystem(env, BACKGROUND_CONTEXT);
  const file = 'standard.txt';
  const target = path.join(cwd, file);
  await api.writeFile(file, 'hello', { flag: 'wx' });
  await expect(api.writeFile(file, 'changed', { flag: 'wx' })).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(api.writeFile(file, 'changed', { flush: true })).rejects.toMatchObject({ code: 'ENOTSUP' });
  await expect(api.rm(file, { recursive: true, maxRetries: 1 })).rejects.toMatchObject({ code: 'ENOTSUP' });
  expect(await api.readFile(file, 'utf8')).toBe('hello');
  expect(await fs.promises.readFile(target, 'utf8')).toBe('hello');
  await api.unlink(file);
  await expect(api.stat(file)).rejects.toMatchObject({ code: 'ENOENT', path: target });
});

describe('NodeExecutionEnv.linkFile against node:fs/promises', () => {
  async function nativeLinkError(existingPath: string, newPath: string): Promise<NodeJS.ErrnoException> {
    try {
      await fs.promises.link(existingPath, newPath);
    } catch (error) {
      return error as NodeJS.ErrnoException;
    }
    throw new Error('expected native fs.promises.link to fail');
  }

  it('creates an atomic hard link sharing the same inode as the native link', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-env-link-'));
    try {
      const localEnv = new NodeExecutionEnv({ cwd: root });
      const source = path.join(root, 'source.txt');
      const nativeDest = path.join(root, 'native-link.txt');
      const envDest = path.join(root, 'env-link.txt');
      await fs.promises.writeFile(source, 'initial');

      await fs.promises.link(source, nativeDest);
      const result = await localEnv.linkFile('source.txt', 'env-link.txt', BACKGROUND_CONTEXT);
      expect(result.ok).toBe(true);

      const sourceStat = await fs.promises.lstat(source);
      const nativeStat = await fs.promises.lstat(nativeDest);
      const envStat = await fs.promises.lstat(envDest);
      expect(envStat.dev).toBe(sourceStat.dev);
      expect(envStat.ino).toBe(sourceStat.ino);
      expect(envStat.ino).toBe(nativeStat.ino);
      expect(envStat.nlink).toBe(3);

      await fs.promises.writeFile(source, 'updated');
      expect(await fs.promises.readFile(envDest, 'utf8')).toBe('updated');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails with already_exists (EEXIST) without overwriting destination', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-env-link-eexist-'));
    try {
      const localEnv = new NodeExecutionEnv({ cwd: root });
      const source = path.join(root, 'source.txt');
      const dest = path.join(root, 'existing.txt');
      await fs.promises.writeFile(source, 'source');
      await fs.promises.writeFile(dest, 'keep');

      const nativeErr = await nativeLinkError(source, dest);
      const result = await localEnv.linkFile('source.txt', 'existing.txt', BACKGROUND_CONTEXT);
      expect(nativeErr.code).toBe('EEXIST');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatchObject({
          name: 'FileError',
          code: 'already_exists',
          nativeCode: nativeErr.code,
          syscall: nativeErr.syscall,
        });
      }
      expect(await fs.promises.readFile(dest, 'utf8')).toBe('keep');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns aborted on pre-aborted context without creating the destination', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-env-link-abort-'));
    try {
      const localEnv = new NodeExecutionEnv({ cwd: root });
      const source = path.join(root, 'source.txt');
      const dest = path.join(root, 'aborted-link.txt');
      await fs.promises.writeFile(source, 'source');

      const result = await localEnv.linkFile('source.txt', 'aborted-link.txt', aborted);
      expect(failure(result)).toEqual({
        name: 'FileError',
        code: 'aborted',
        message: 'aborted',
        path: dest,
      });
      expect(fs.existsSync(dest)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('matches native link error payloads for missing sources and directories', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-env-link-err-'));
    try {
      const localEnv = new NodeExecutionEnv({ cwd: root });
      const missing = path.join(root, 'missing.txt');
      const dest = path.join(root, 'dest.txt');
      const dir = path.join(root, 'dir');
      await fs.promises.mkdir(dir);

      const nativeMissing = await nativeLinkError(missing, dest);
      const missingResult = await localEnv.linkFile('missing.txt', 'dest.txt', BACKGROUND_CONTEXT);
      expect(missingResult.ok).toBe(false);
      if (!missingResult.ok) {
        expect(missingResult.error).toMatchObject({
          name: 'FileError',
          code: 'not_found',
          nativeCode: nativeMissing.code,
          syscall: nativeMissing.syscall,
          path: nativeMissing.path,
        });
      }

      const nativeDir = await nativeLinkError(dir, dest);
      const dirResult = await localEnv.linkFile('dir', 'dest.txt', BACKGROUND_CONTEXT);
      expect(dirResult.ok).toBe(false);
      if (!dirResult.ok) {
        expect(dirResult.error).toMatchObject({
          name: 'FileError',
          nativeCode: nativeDir.code,
          syscall: nativeDir.syscall,
          path: nativeDir.path,
        });
      }
      expect(fs.existsSync(dest)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
