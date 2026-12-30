#!/usr/bin/env node

/**
 * CLI Entry Point for po
 *
 * The executable installed as the po binary.
 */

import { fileURLToPath, pathToFileURL } from 'node:url';

import { informationalRequest } from '../cli/router';
import { prepareAgentDirectory } from './agentDirectory';

const { initializeAgentDirectory, runtimeEnvironment, path, localFiles } = prepareAgentDirectory(process.env);

async function main(): Promise<number | undefined> {
  const args = process.argv.slice(2);
  // Inspection and informational paths must not import settings or seed an agent home.
  if (!['db', 'host', 'version'].includes(args[0] ?? '') && !informationalRequest(args))
    await initializeAgentDirectory();
  if (runtimeEnvironment?.checkoutRoot) {
    const target = path.join(runtimeEnvironment.checkoutRoot, 'packages/cli/po-cli/dist/bin/cli.mjs');
    const realTarget = await localFiles.realpath(target).catch((error: Error & { code?: string }) => {
      if (error.code === 'ENOENT')
        throw new Error(`Local checkout CLI build is missing: ${target}. Build @agimon-ai/po-cli first.`);
      throw error;
    });
    if (realTarget !== (await localFiles.realpath(fileURLToPath(import.meta.url)))) {
      await import(pathToFileURL(target).href);
      return;
    }
  }
  const { loadCliLocale } = await import('../cli/locale');
  await loadCliLocale(process.env);
  const { runCli } = await import('../cli/cliApp');
  return runCli(args);
}

main().then(
  (exitCode) => {
    if (exitCode !== undefined) process.exitCode = exitCode;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[po] ${message}\n`);
    process.exitCode = 1;
  },
);
