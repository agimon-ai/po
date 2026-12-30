import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { isPoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { expect, it } from 'vitest';

import server, { serverPlugin } from '../../generated/server';

it('publishes the native server plugin while retiring the matched Pi activation entry', () => {
  expect(server).toBe(serverPlugin);
  expect(isPoEffectServerPlugin(server)).toBe(true);
  const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  expect(packageJson.pi).toBeUndefined();
  expect(packageJson.exports['./extensions/pi']).toBeUndefined();
  for (const retired of ['./runs/background/cliRunnerEntry', './fablePlan', './fablePlanApi']) {
    expect(packageJson.exports[retired]).toBeUndefined();
  }
  for (const retired of [
    'services/claudeFableProfile/index.ts',
    'services/fablePlanBridge/index.ts',
    'schemas/fablePlanApi.ts',
    'bin/cliRunner.ts',
  ]) {
    expect(existsSync(new URL(`../../src/${retired}`, import.meta.url))).toBe(false);
  }
  expect(
    existsSync(
      fileURLToPath(new URL('../../src/extensions/workspaces/sessions/(backend)/root.cli.ts', import.meta.url)),
    ),
  ).toBe(false);
});
