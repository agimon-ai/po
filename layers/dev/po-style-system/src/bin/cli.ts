#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { StyleSystemHost } from '@agimon-ai/po-style-system-tooling';
import { Effect } from 'effect';

import { runDesignCli } from '../services/designCli';
import type { DesignCliHost } from '../services/designCli/type';
import { createAtomicDesignOperationFiles } from '../services/designOperations/sync';
import { StoryPreviewService } from '../services/storyPreview/standalone';

// safety-cap: 2 MiB CLI subprocess output cap
const CLI_OUTPUT_SAFETY_BYTES = 2 * 1024 * 1024;
const DISCOVERY_TIMEOUT_MS = 120_000;

function createNodeStyleSystemHost(): StyleSystemHost {
  return {
    fs: fs as StyleSystemHost['fs'],
    path: {
      sep: path.sep,
      basename: path.basename,
      dirname: path.dirname,
      extname: path.extname,
      isAbsolute: path.isAbsolute,
      join: path.join,
      normalize: path.normalize,
      parse: path.parse,
      relative: path.relative,
      resolve: path.resolve,
    },
    os: {
      homedir: os.homedir,
      tmpdir: os.tmpdir,
    },
  };
}

async function upstreamCliPath(): Promise<string> {
  const require = createRequire(import.meta.url);
  const packageJsonPath = require.resolve('@agimon-ai/po-style-system-tooling/package.json') as string;
  const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as {
    bin?: string | Record<string, string>;
  };
  const bin = typeof packageJson.bin === 'string' ? packageJson.bin : packageJson.bin?.['po-style-system-tooling'];
  if (bin === undefined) throw new Error('The installed style-system package does not expose its CLI.');
  return path.resolve(path.dirname(packageJsonPath), bin);
}

async function delegateDiscovery(values: readonly string[], workspace: string): Promise<number> {
  const child = spawn(process.execPath, [await upstreamCliPath(), ...values], {
    cwd: workspace,
    env: { ...process.env },
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  const result = await runAtBoundary(
    Effect.callback<number>((resume) => {
      let outputBytes = 0;
      let settled = false;
      let exceeded = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const finish = (code: number): void => {
        if (settled) return;
        settled = true;
        if (timeout !== undefined) clearTimeout(timeout);
        resume(Effect.succeed(code));
      };
      const forward = (chunk: Buffer, stream: { write(chunk: Uint8Array): boolean }): void => {
        outputBytes += chunk.byteLength;
        if (outputBytes > CLI_OUTPUT_SAFETY_BYTES) {
          exceeded = true;
          child.kill('SIGTERM');
          return;
        }
        stream.write(chunk);
      };
      child.once('error', (error: Error) => {
        process.stderr.write(`${error.message}\n`);
        finish(3);
      });
      child.once('exit', (code, signal) => {
        if (exceeded || signal !== null) finish(3);
        else finish(code ?? 3);
      });
      child.stdout.on('data', (chunk: Buffer) => forward(chunk, process.stdout));
      child.stderr.on('data', (chunk: Buffer) => forward(chunk, process.stderr));
      timeout = setTimeout(() => {
        exceeded = true;
        child.kill('SIGTERM');
      }, DISCOVERY_TIMEOUT_MS);
      return Effect.sync(() => {
        if (timeout !== undefined) clearTimeout(timeout);
        if (!settled) child.kill('SIGTERM');
      });
    }),
  );
  if (result === 3) process.stderr.write('style-system discovery timed out, exceeded its output limit, or failed.\n');
  return result;
}

function createNodeDesignCliHost(): DesignCliHost {
  const host = createNodeStyleSystemHost();
  return {
    cwd: () => process.cwd(),
    resolvePath: (...segments) => path.resolve(...segments),
    realpath: (filePath) => fs.realpath(filePath),
    writeStdout: (chunk) => {
      process.stdout.write(chunk);
    },
    writeStderr: (chunk) => {
      process.stderr.write(chunk);
    },
    files: createAtomicDesignOperationFiles(fs, path),
    path,
    createPreviews: (workspace) => new StoryPreviewService(workspace, { host, files: fs }),
    delegateDiscovery,
  };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return runDesignCli(argv, createNodeDesignCliHost());
}

async function runIfInvoked(): Promise<void> {
  const invoked =
    process.argv[1] !== undefined &&
    (await fs.realpath(process.argv[1])) === (await fs.realpath(fileURLToPath(import.meta.url)));
  if (invoked) process.exitCode = await main();
}

void runIfInvoked().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 3;
});
