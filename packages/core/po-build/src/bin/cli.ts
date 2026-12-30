#!/usr/bin/env node
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Command, Option } from 'commander';

import { defineHostConfig } from '../services/hostConfig';
import type { PoHostConfig, PoHostTarget } from '../services/hostConfig/type';
import { generateModels } from '../services/modelCodegen';
import { migrationsManifest } from '../services/modelCodegen/manifest';
import { resolveTarget } from '../services/resolveTarget';
import { buildHost } from '../services/rolldownHost';
import { scanExtensions } from '../services/scan';

/** A path option relative to the config file; bare package specifiers stay as written. */
function fromConfig(directory: string, value: string): string {
  return value.startsWith('.') ? path.resolve(directory, value) : value;
}

async function main(argv: readonly string[]): Promise<void> {
  const { version } = createRequire(import.meta.url)('@agimon-ai/po-build/package.json') as { version: string };
  const values = new Command('po-build')
    .description('Build a host or generate database migrations.')
    .version(version)
    .version(version, '-v')
    .addHelpText(
      'after',
      '\nExamples:\n  po-build --models . --check\n  po-build --config host.ts\n\nEnvironment:\n  No environment variables required.\n\nExit codes:\n  0 success, 1 invalid input, stale migrations or build failure.',
    )
    .optionsGroup('Models:')
    .option('--models <dir>', 'Generate migrations for a package and print JSON')
    .option('--check', 'Check migrations without writing files')
    .optionsGroup('Host build:')
    .option('--config <file>', 'Load a host configuration')
    .addOption(new Option('--target <node|cloudflare>', 'Override the host target').choices(['node', 'cloudflare']))
    .option('--platform <module>', 'Override the platform module')
    .option(
      '--override <Name=module>',
      'Replace a service module (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .parse(argv, { from: 'user' })
    .opts<{
      models?: string;
      check?: boolean;
      config?: string;
      target?: PoHostTarget;
      platform?: string;
      override: string[];
    }>();
  if (values.models) {
    const packageDir = path.resolve(values.models);
    const graph = scanExtensions({ packageDir });
    if (graph.notices.length) throw new Error(JSON.stringify(graph.notices));
    const database = generateModels(packageDir, resolveTarget(graph, 'server').models, values.check);
    const manifest = migrationsManifest(database);
    process.stdout.write(JSON.stringify({ contributions: [database.contribution], manifest }));
    return;
  }
  if (!values.config) throw new Error('Specify --config <file> or --models <dir>. See po-build --help.');
  const file = path.resolve(values.config);
  const directory = path.dirname(file);
  const loaded = (await import(pathToFileURL(file).href)) as { default?: PoHostConfig };
  if (!loaded.default || typeof loaded.default !== 'object') throw new Error(`${file} has no default host config.`);
  const overrides: Record<string, string> = { ...loaded.default.overrides };
  for (const pair of values.override) {
    const separator = pair.indexOf('=');
    if (separator <= 0 || separator === pair.length - 1)
      throw new Error(`Invalid --override '${pair}'. Expected Name=module.`);
    overrides[pair.slice(0, separator)] = pair.slice(separator + 1);
  }
  const platformModule = values.platform ?? loaded.default.platformModule;
  const config = defineHostConfig({
    ...loaded.default,
    ...(values.target ? { target: values.target } : {}),
    ...(platformModule ? { platformModule: fromConfig(directory, platformModule) } : {}),
    overrides: Object.fromEntries(
      Object.entries(overrides).map(([name, module]) => [name, fromConfig(directory, module)]),
    ),
  });
  await buildHost(config, directory);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`po-build: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
