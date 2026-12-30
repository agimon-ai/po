/**
 * Node host adapters for @agimon-ai/po-browse-tool composition root and in-process helpers.
 *
 * Kept strictly inside `src/bin/` so `src/container/index.ts` and `src/container/inProcess.ts`
 * stay free of direct Node.js builtin imports and ambient `process` globals.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { Effect, Path } from 'effect';

import type { ExtensionLinkTokenCrypto } from '../server/extensionLinkTokens.js';
import type { BrowserLockFs } from '../services/BrowserLockManager.js';
import type { BrowserServiceHost } from '../services/BrowserService.js';
import type { ChromeForTestingHost } from '../services/ChromeForTestingService.js';
import type { CodeSnippetFs } from '../services/CodeSnippetService.js';
import type { ProfileFs, ProfileHost } from '../services/ProfileService.js';
import type { ProxyConfigHost } from '../services/ProxyConfigService.js';
import type { SpecBundlerFs } from '../services/SpecBundlerService.js';
import type { SpecDiscoveryFs } from '../services/SpecDiscoveryService.js';
import type { SpecMetadataFs } from '../services/SpecMetadataService.js';
import type { StealthLauncherHost } from '../services/StealthLauncher.js';
import type { TestInfoFs } from '../services/TestInfoAdapter.js';
import type { ToolFileSystem } from '../types/index.js';
import type { DockerChromeForTestingHost, DockerCommandResult } from '../utils/dockerChromeForTesting.js';
import type { EnvironmentPartitionCrypto } from '../utils/environmentPartition.js';
import type { OwnerContextHost } from '../utils/ownerContext.js';
import type { ProcessExecFileOptions } from '../utils/processTree.js';
import type { ProxyAuthExtensionHost } from '../utils/proxyAuthExtension.js';
import type { WorkspaceRootFs } from '../utils/workspaceRoot.js';

export function nodePaths(): Path.Path {
  return Path.make({ ...Effect.runSync(Effect.provide(Path.Path, Path.layer)), ...path });
}

export function nodeToolFs(): ToolFileSystem {
  return {
    access: (target) => fs.access(target),
    lstat: (target) => fs.lstat(target),
    mkdir: (target, options) => fs.mkdir(target, options),
    readdir: (target) => fs.readdir(target),
    realpath: (target) => fs.realpath(target),
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    rm: (target, options) => fs.rm(target, options),
    writeFile: (target, data, encoding) =>
      encoding ? fs.writeFile(target, data, encoding) : fs.writeFile(target, data),
    async sha256File(target) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(target)) hash.update(chunk as Buffer);
      return hash.digest('hex');
    },
  };
}

export function nodeLockFs(): BrowserLockFs {
  return {
    access: (target) => fs.access(target),
    lstat: (target) => fs.lstat(target),
    readFile: (target, encoding) => fs.readFile(target, encoding),
    readlink: (target) => fs.readlink(target),
    unlink: (target) => fs.unlink(target),
  };
}

export function nodeCodeSnippetFs(): CodeSnippetFs {
  return {
    mkdir: (target, options) => fs.mkdir(target, options),
    readdir: (target, options) => fs.readdir(target, options),
    readFile: (target, encoding) => fs.readFile(target, encoding),
    stat: (target) => fs.stat(target),
    writeFile: (target, content, encoding) => fs.writeFile(target, content, encoding),
  };
}

export function nodeSpecBundlerFs(): SpecBundlerFs {
  return {
    access: (target) => fs.access(target),
    mkdir: (target, options) => fs.mkdir(target, options),
    realpath: (target) => fs.realpath(target),
    symlink: (target, linkPath, type) => fs.symlink(target, linkPath, type),
    unlink: (target) => fs.unlink(target),
    tmpdir: () => os.tmpdir(),
    fileURLToPath: (url) => fileURLToPath(url),
  };
}

export function nodeSpecDiscoveryFs(): SpecDiscoveryFs {
  return {
    access: (target) => fs.access(target),
    readdir: (target, options) => fs.readdir(target, options),
    readFile: (target, encoding) => fs.readFile(target, encoding),
  };
}

export function nodeSpecMetadataFs(): SpecMetadataFs {
  return {
    readFile: (target, encoding) => fs.readFile(target, encoding),
  };
}

export function nodeTestInfoFs(): TestInfoFs {
  return {
    copyFile: (source, destination) => fs.copyFile(source, destination),
    mkdir: (target, options) => fs.mkdir(target, options),
    writeFile: (target, data) => fs.writeFile(target, data),
  };
}

export function nodeProxyConfigHost(): ProxyConfigHost {
  return {
    readFile: (target, encoding) => fs.readFile(target, encoding),
    homedir: () => os.homedir(),
  };
}

export function nodeProxyAuthExtensionHost(): ProxyAuthExtensionHost {
  return {
    mkdtemp: (prefix) => fs.mkdtemp(prefix),
    chmod: (target, mode) => fs.chmod(target, mode),
    writeFile: (target, data, options) => fs.writeFile(target, data, options),
    rm: (target, options) => fs.rm(target, options),
    tmpdir: () => os.tmpdir(),
    pid: () => process.pid,
  };
}

export function nodeBrowserServiceHost(): BrowserServiceHost {
  return {
    ...nodeProxyAuthExtensionHost(),
    access: (target) => fs.access(target),
    appendFile: (target, data) => fs.appendFile(target, data),
    mkdir: (target, options) => fs.mkdir(target, options),
    readdir: (target, options) => fs.readdir(target, options),
    readFile: ((target: string, encoding?: 'utf8') =>
      encoding ? fs.readFile(target, encoding) : fs.readFile(target)) as BrowserServiceHost['readFile'],
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    stat: (target) => fs.stat(target),
    writeFile: (target, data, options) =>
      options === undefined ? fs.writeFile(target, data) : fs.writeFile(target, data, options),
    homedir: () => os.homedir(),
    platform: () => process.platform,
    pid: () => process.pid,
    env: () => process.env,
    getuid: typeof process.getuid === 'function' ? () => process.getuid!() : undefined,
    kill: nodeKill,
    fileURLToPath: (url) => fileURLToPath(url),
    sha256Hex: (value) => createHash('sha256').update(value).digest('hex'),
    spawn: (command, args, options) => spawn(command, args, options),
    getParentPid: (pid) =>
      Effect.runPromise(
        Effect.callback<number | null>((resume) => {
          const child = execFile('ps', ['-p', String(pid), '-o', 'ppid='], { timeout: 3_000 }, (error, stdout) => {
            if (error) {
              resume(Effect.succeed(null));
              return;
            }
            const ppid = Number(stdout.trim());
            resume(Effect.succeed(Number.isFinite(ppid) ? ppid : null));
          });
          return Effect.sync(() => {
            child.kill();
          });
        }),
      ),
  };
}

export function nodeStealthLauncherHost(): StealthLauncherHost {
  return {
    ...nodeProxyAuthExtensionHost(),
    access: (target) => fs.access(target),
    mkdir: (target, options) => fs.mkdir(target, options),
    platform: () => os.platform(),
    homedir: () => os.homedir(),
    pid: () => process.pid,
    env: () => process.env,
    kill: nodeKill,
    fileURLToPath: (url) => fileURLToPath(url),
    spawn: (command, args, options) => spawn(command, args, options),
  };
}

export function nodeChromeForTestingHost(): ChromeForTestingHost {
  return {
    homedir: () => os.homedir(),
    platform: () => os.platform(),
    arch: () => os.arch(),
    access: (target, mode) =>
      mode === 'executable' ? fs.access(target, fsConstants.X_OK) : fs.access(target, fsConstants.F_OK),
    stat: (target) => fs.stat(target),
    readFile: (target, encoding) => fs.readFile(target, encoding),
    writeFile: (target, content, encoding) => fs.writeFile(target, content, encoding),
    mkdir: (target, options) => fs.mkdir(target, options),
    rm: (target, options) => fs.rm(target, options),
    chmod: (target, mode) => fs.chmod(target, mode),
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    async writeStream(target, stream) {
      const fileStream = createWriteStream(target);
      const reader = stream.getReader();
      const nodeStream = new Readable({
        async read() {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
          } else {
            this.push(value);
          }
        },
      });
      await pipeline(nodeStream, fileStream);
    },
    runCommand(command, args) {
      return Effect.runPromise(
        Effect.callback<number | null, { readonly _tag: 'SpawnError'; readonly error: unknown }>((resume) => {
          const proc = spawn(command, args);
          const onClose = (code: number | null) => {
            proc.removeListener('error', onError);
            resume(Effect.succeed(code));
          };
          const onError = (error: unknown) => {
            proc.removeListener('close', onClose);
            resume(Effect.fail({ _tag: 'SpawnError', error }));
          };
          proc.on('close', onClose);
          proc.on('error', onError);
          return Effect.sync(() => {
            proc.removeListener('close', onClose);
            proc.removeListener('error', onError);
            proc.kill();
          });
        }),
      ).catch((failure: unknown) => {
        throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
          ? failure.error
          : failure;
      });
    },
  };
}

export function nodeDockerChromeForTestingHost(): DockerChromeForTestingHost {
  return {
    access: (target) => fs.access(target),
    readFile: (target, encoding) => fs.readFile(target, encoding),
    fileURLToPath: (url) => fileURLToPath(url),
    runDockerCommand(args, stdio) {
      return Effect.runPromise(
        Effect.callback<DockerCommandResult, { readonly _tag: 'DockerError'; readonly error: unknown }>((resume) => {
          let stderr = '';
          const child = spawn('docker', args, {
            stdio: stdio === 'pipe' ? ['ignore', 'pipe', 'pipe'] : ['ignore', stdio, stdio],
          });

          const onStderrData = (chunk: Buffer | string) => {
            stderr += chunk.toString('utf8');
          };
          if (stdio === 'pipe') {
            child.stderr?.on('data', onStderrData);
          }

          const onError = (error: unknown) => {
            child.removeListener('close', onClose);
            resume(Effect.fail({ _tag: 'DockerError', error }));
          };
          const onClose = (code: number | null) => {
            child.removeListener('error', onError);
            resume(
              Effect.succeed({
                exitCode: code ?? 1,
                stderr,
              }),
            );
          };

          child.on('error', onError);
          child.once('close', onClose);
          return Effect.sync(() => {
            child.stderr?.removeListener('data', onStderrData);
            child.removeListener('error', onError);
            child.removeListener('close', onClose);
            child.kill();
          });
        }),
      ).catch((failure: unknown) => {
        throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
          ? failure.error
          : failure;
      });
    },
  };
}

export function nodeExecFile(
  file: string,
  args: readonly string[],
  options?: ProcessExecFileOptions & { readonly cwd?: string },
): Promise<{ stdout: string; stderr: string }> {
  return Effect.runPromise(
    Effect.callback<{ stdout: string; stderr: string }, { readonly _tag: 'ExecError'; readonly error: unknown }>(
      (resume) => {
        const child = execFile(file, args, { encoding: 'utf-8', ...options }, (error, stdout, stderr) => {
          if (error) {
            resume(Effect.fail({ _tag: 'ExecError', error: Object.assign(error, { stdout, stderr }) }));
            return;
          }
          resume(Effect.succeed({ stdout: String(stdout), stderr: String(stderr) }));
        });
        return Effect.sync(() => {
          child.kill();
        });
      },
    ),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
}

export async function nodeGetProcessCommandLine(pid: number): Promise<string> {
  try {
    const { stdout } = await nodeExecFile('ps', ['-p', String(pid), '-o', 'command=']);
    return stdout.trim();
  } catch (error) {
    // A process can exit between enumeration and ps. Never log command lines.
    Effect.runSync(
      Effect.logDebug('Process lookup failed', { pid, error: error instanceof Error ? error.name : typeof error }),
    );
    return '';
  }
}

export function nodeLinkTokenCrypto(): ExtensionLinkTokenCrypto {
  return {
    sha256Sync: (data) => createHash('sha256').update(data).digest(),
    timingSafeEqual: (left, right) => timingSafeEqual(left, right),
  };
}

export function nodeEnvironmentPartitionCrypto(): EnvironmentPartitionCrypto {
  return {
    sha256Hex: (data) => createHash('sha256').update(data).digest('hex'),
  };
}

export function nodeWorkspaceRootFs(): WorkspaceRootFs {
  return {
    existsSync: (target) => existsSync(target),
  };
}

export function nodeOwnerContextHost(): OwnerContextHost {
  return {
    lstat: (target) => fs.lstat(target),
    mkdir: (target, options) => fs.mkdir(target, options),
    realpath: (target) => fs.realpath(target),
    tmpdir: () => os.tmpdir(),
    sha256Hex: (data) => createHash('sha256').update(data).digest('hex'),
  };
}

export function nodeProfileFs(): ProfileFs {
  return {
    chmod: (target, mode) => fs.chmod(target, mode),
    lstat: (target) => fs.lstat(target),
    mkdir: (target, options) => fs.mkdir(target, options),
    open: (target, flags, mode) => fs.open(target, flags, mode),
    readdir: (target, options) => fs.readdir(target, options),
    readFile: (target, encoding) => fs.readFile(target, encoding),
    realpath: (target) => fs.realpath(target),
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    rm: (target, options) => fs.rm(target, options),
    unlink: (target) => fs.unlink(target),
    writeFile: (target, data, options) => fs.writeFile(target, data, options),
  };
}

export function nodeProfileHost(): ProfileHost {
  return {
    fs: nodeProfileFs(),
    homedir: () => os.homedir(),
    crypto: nodeEnvironmentPartitionCrypto(),
  };
}

export function nodeReadFileUtf8(target: string): Promise<string> {
  return fs.readFile(target, 'utf8');
}

export async function nodeReadFileBytes(target: string): Promise<Uint8Array> {
  return fs.readFile(target);
}

export function nodeCurrentPid(): number {
  return process.pid;
}

export function nodePlatform(): string {
  return process.platform;
}

export function nodeCwd(): string {
  return process.cwd();
}

export function nodeProcessEnv(): Record<string, string | undefined> {
  return process.env;
}

export function nodeProcessRecord(): Record<string, unknown> {
  return process as unknown as Record<string, unknown>;
}

export function nodeKill(pid: number, signal?: string | number): void {
  process.kill(pid, signal as NodeJS.Signals | number);
}

export function nodeEmitWarning(warning: string, options?: { readonly code?: string }): void {
  process.emitWarning(warning, options);
}

export function nodeIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as { readonly code?: string }).code === 'EPERM';
  }
}

/** Whether the SIGKILL was delivered; false when the process already went away. */
export function nodeKillProcess(pid: number): boolean {
  try {
    return process.kill(pid, 'SIGKILL');
  } catch {
    // Documented fallback: ESRCH (already gone) or EPERM both mean no signal was delivered.
    return false;
  }
}
