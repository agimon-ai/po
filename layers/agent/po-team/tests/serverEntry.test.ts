import { isPoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { expect, it } from 'vitest';

import serverPlugin, { serverPlugin as teamServerPlugin } from '../generated/server';

it('exposes the server plugin through the loader default export', () => {
  expect(serverPlugin).toBe(teamServerPlugin);
  expect(isPoEffectServerPlugin(serverPlugin)).toBe(true);
});
