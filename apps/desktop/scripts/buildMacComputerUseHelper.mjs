import { spawnSync } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { assertSupportedDesktopTarget } from '@agimon-ai/po-runtime-bundle/desktopTarget';

assertSupportedDesktopTarget();

if (process.platform === 'darwin') {
  const packageDirectory = fileURLToPath(new URL('../native/macos-computer-use/', import.meta.url));
  const outputDirectory = fileURLToPath(new URL('../build/native/', import.meta.url));
  const swiftArguments = ['-c', 'release', '--arch', 'arm64', '--package-path', packageDirectory];
  const result = spawnSync('swift', ['build', ...swiftArguments], {
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error('Failed to build the macOS computer-use helper.');
  const binaryDirectory = spawnSync('swift', ['build', '--show-bin-path', ...swiftArguments], { encoding: 'utf8' });
  if (binaryDirectory.status !== 0)
    throw new Error(`Failed to resolve the macOS computer-use helper output path.\n${binaryDirectory.stderr}`);
  const source = path.join(binaryDirectory.stdout.trim(), 'po-computer-use-helper');
  await rm(outputDirectory, { recursive: true, force: true });
  await mkdir(outputDirectory, { recursive: true });
  // macOS knows a capture client by its file. Two processes from one file cut off each other's connection,
  // so listening and recording run from their own copies and leave the helper free to look.
  for (const name of ['po-computer-use-helper', 'po-computer-use-sound', 'po-computer-use-recorder'])
    await cp(source, path.join(outputDirectory, name));
}
