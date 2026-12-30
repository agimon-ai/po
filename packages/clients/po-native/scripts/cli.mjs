#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { Command } from 'commander';

import manifest from '../package.json' with { type: 'json' };
import { main } from './buildAdHoc.mjs';
const { version } = manifest;
const gems = path.resolve('.build/gems');
const env = {
  ...process.env,
  GEM_HOME: gems,
  GEM_PATH: gems,
  PATH: path.join(gems, 'bin') + path.delimiter + process.env.PATH,
};
const program = new Command('po-native')
  .description('Run Expo or build signed local releases.')
  .enablePositionalOptions()
  .configureOutput({ writeErr: () => process.stderr.write('Invalid arguments. Use po-native --help.\n') });
const commands = {
  build: ['Export all platforms to dist/shell.', 'export', '--platform', 'all', '--output-dir', 'dist/shell'],
  start: ['Start the development server.', 'start'],
  'native:prebuild': ['Generate native projects without installing dependencies.', 'prebuild', '--no-install'],
  ios: ['Run iOS in Release mode.', 'run:ios', '--configuration', 'Release'],
  android: ['Run Android in release mode.', 'run:android', '--variant', 'release'],
};
for (const [name, [description, ...defaults]] of Object.entries(commands)) {
  program
    .command(name)
    .helpGroup('Expo:')
    .description(description)
    .argument('[args...]', 'Forward to Expo unchanged. Use -- before Expo help or version flags.')
    .allowUnknownOption()
    .passThroughOptions()
    .action(() => {
      execFileSync('expo', [...defaults, ...process.argv.slice(3)], {
        stdio: 'inherit',
        env: name === 'ios' ? env : process.env,
      });
    });
}
program
  .command('ios:setup')
  .helpGroup('Setup:')
  .description('Install CocoaPods 1.16.2 in .build/gems.')
  .action(() => {
    execFileSync('gem', ['install', 'cocoapods', '--version', '1.16.2', '--no-document', '--install-dir', gems], {
      stdio: 'inherit',
      env,
    });
  });
for (const name of ['ios:adhoc', 'ios:testflight', 'android:adhoc']) {
  const [platform, mode] = name.split(':');
  program
    .command(name)
    .helpGroup('Local releases:')
    .description('Build a signed ' + platform + ' ' + mode + ' artifact locally without uploading.')
    .action(() => main(platform, mode));
}
for (const command of [program, ...program.commands]) {
  command
    .version(version)
    .option('-v', 'Print version.')
    .on('option:v', () => {
      process.stdout.write(version + '\n');
      process.exit(0);
    })
    .addHelpText(
      'after',
      '\nExamples:\n  po-native start --clear\n  po-native ios --device\nEnvironment: APPLE_TEAM_ID and PO_NATIVE_IOS_* or PO_NATIVE_ANDROID_* for signing.\nExit codes: 0 success, 1 invalid input or setup failure.',
    );
}
// Reserve informational flags before Expo passthrough stops parsing at its first operand.
const args = process.argv.slice(2);
const boundary = args.indexOf('--');
const info = args
  .slice(0, boundary < 0 ? args.length : boundary)
  .find((arg) => ['--help', '-h', '--version', '-v', '-V'].includes(arg));
const input = boundary > 0 && Object.hasOwn(commands, args[0]) ? args.slice(0, boundary) : args;
program.parse(info && program.commands.some((command) => command.name() === args[0]) ? [args[0], info] : input, {
  from: 'user',
});
