#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { Schema } from 'effect';

import { isSparoError } from '../dataTypes/sparoErrors.js';
import { SparsePolicy } from '../schemas/SparsePolicy.js';
import { buildProgram } from '../server/commands/index.js';
import { createSparoEngine } from '../services/createSparoEngine.js';
import type { Logger } from '../types/logging/logger.js';
import { CommandRunner, nodeFileSystem } from './nodeAdapters.js';

const args = process.argv.slice(2);
const minimumLogLevel = args[0] === '--log-level' ? args.splice(0, 2)[1]?.toLowerCase() : 'info';

const logger: Logger = {
  debug: (message) => {
    if (minimumLogLevel === 'debug' || minimumLogLevel === 'trace') process.stderr.write(`debug: ${message}\n`);
  },
  info: (message) => {
    process.stdout.write(`${message}\n`);
  },
  warn: (message) => {
    process.stderr.write(`warning: ${message}\n`);
  },
  error: (message) => {
    process.stderr.write(`error: ${message}\n`);
  },
};

async function main(): Promise<void> {
  const index = args.findIndex((arg) => arg === '--policy' || arg === '--policy-json');
  const input = index < 0 ? undefined : args[index + 1];
  const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };
  if (index < 0 && (args.length === 0 || args.includes('--help') || args.includes('-h'))) {
    logger.info(
      'Usage: sparo (--policy <file> | --policy-json <json>) <command>\nCommands: init, profiles, plan, create, status, expand, reapply, install, remove, doctor\nPass a policy with a command for its help.',
    );
    return;
  }
  if (index < 0 && (args.includes('--version') || args.includes('-V'))) {
    logger.info(version);
    return;
  }
  if (!input) throw new Error('Pass --policy <file> or --policy-json <json> with the sparse policy');
  const text = args[index] === '--policy-json' ? input : await readFile(input, 'utf8');
  const policy = Schema.decodeUnknownSync(SparsePolicy, { onExcessProperty: 'error' })(JSON.parse(text) as unknown);
  args.splice(index, 2);
  const controller = new AbortController();
  const abort = () => {
    controller.abort(new Error('Sparo interrupted'));
  };
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy,
      signal: controller.signal,
    });
    await buildProgram(engine, logger, version, {
      cwd: () => process.cwd(),
      setExitCode: (code) => {
        process.exitCode = code;
      },
    }).parseAsync(args, { from: 'user' });
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}

void main().catch((error: unknown) => {
  logger.error(isSparoError(error) ? `[${error.code}] ${error.message}` : String(error));
  process.exitCode = 1;
});
