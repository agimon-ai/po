import * as chalkImport from 'chalk';
import type { StyleSystemHost } from '../services/host';

function resolveChalk(value: unknown, depth: number = 0): typeof import('chalk').default {
  if (
    value &&
    (typeof value === 'object' || typeof value === 'function') &&
    'red' in value &&
    typeof (value as { red?: unknown }).red === 'function'
  ) {
    return value as typeof import('chalk').default;
  }

  if (depth < 3 && value && (typeof value === 'object' || typeof value === 'function') && 'default' in value) {
    return resolveChalk((value as { default: unknown }).default, depth + 1);
  }

  throw new Error('Unable to resolve chalk instance');
}

const chalk = resolveChalk(chalkImport);

export function createPrint(host: StyleSystemHost) {
  const writeOut = (line: string) => {
    host.process?.writeStdout?.(`${line}\n`);
  };
  const writeErr = (line: string) => {
    host.process?.writeStderr?.(`${line}\n`);
  };

  return {
    info: (message: string) => {
      writeOut(chalk.cyan(message));
    },
    success: (message: string) => {
      writeOut(chalk.green(message));
    },
    warning: (message: string) => {
      writeOut(chalk.yellow(message));
    },
    error: (message: string, error?: Error | string) => {
      if (error) {
        const errorMsg = error instanceof Error ? error.message : error;
        writeErr(`${chalk.red(message)} ${errorMsg}`);
      } else {
        writeErr(chalk.red(message));
      }
    },
    debug: (message: string) => {
      writeOut(chalk.gray(message));
    },
    header: (message: string) => {
      writeOut(chalk.bold.cyan(message));
    },
    item: (message: string) => {
      writeOut(chalk.white(`   - ${message}`));
    },
    indent: (message: string) => {
      writeOut(chalk.white(`   ${message}`));
    },
    highlight: (message: string) => {
      writeOut(chalk.bold.green(message));
    },
    newline: () => {
      writeOut('');
    },
    divider: () => {
      writeOut(chalk.gray('.'.repeat(60)));
    },
  };
}
