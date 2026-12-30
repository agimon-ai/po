import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertSupportedDesktopTarget } from '@agimon-ai/po-runtime-bundle/desktopTarget';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetName = assertSupportedDesktopTarget();
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--environment=test')) {
  throw new Error('Usage: packageElectron.mjs [--environment=test]');
}
const testFlavor = args[0] === '--environment=test';
const arch = targetName.slice(targetName.lastIndexOf('-') + 1);
const version = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version;
const source = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, encoding: 'utf8' });
const commit = source.stdout?.trim();
if (source.status !== 0 || !/^[0-9a-f]{40}$/u.test(commit ?? ''))
  throw new Error('Cannot determine desktop source commit.');
// Signed plist fields retain full SemVer and source identity across the build/upload boundary.
const builderArgs = [
  '--config',
  'electron-builder.yml',
  '--publish',
  'never',
  `--${arch}`,
  `--config.mac.extendInfo.PoVersion=${version}`,
  `--config.mac.extendInfo.PoCommit=${commit}`,
];
if (testFlavor) {
  builderArgs.push(
    '--config.appId=ai.agimon.po.test',
    '--config.productName=Po Test',
    '--config.extraMetadata.poEnvironment=test',
    '--config.mac.extendInfo.PoEnvironment=test',
    '--config.directories.output=release-test',
  );
}
const outputDirectory = process.env.PO_DESKTOP_OUTPUT_DIR?.trim();
const requireSigning =
  testFlavor || process.env.PO_DESKTOP_REQUIRE_SIGNING === '1' || process.env.PO_DESKTOP_REQUIRE_SIGNING === 'true';
if (outputDirectory !== undefined && outputDirectory !== '') {
  if (!path.isAbsolute(outputDirectory)) throw new Error('PO_DESKTOP_OUTPUT_DIR must be an absolute path.');
  builderArgs.push(`--config.directories.output=${testFlavor ? path.join(outputDirectory, 'test') : outputDirectory}`);
}
if (requireSigning) {
  if ((process.env.CSC_NAME ?? '').trim() === '') throw new Error('CSC_NAME is required for a signed desktop package.');
  builderArgs.push('--config.forceCodeSigning=true');
}
// Electron Builder expects a qualifier; the native codesign hook still needs the full CSC_NAME.
const identity = process.env.CSC_NAME?.trim();
if (identity) builderArgs.push(`--config.mac.identity=${identity.replace(/^Developer ID Application:\s*/u, '')}`);
const result = spawnSync('npx', ['--yes', 'electron-builder@26.0.12', ...builderArgs], {
  cwd: packageRoot,
  stdio: 'inherit',
});
if (result.error || result.status !== 0) throw new Error(`electron-builder failed for ${targetName}.`);
