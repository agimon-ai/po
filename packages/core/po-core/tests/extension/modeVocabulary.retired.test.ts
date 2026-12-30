import { expect, it } from 'vitest';

import { defineWebPlugin } from '../../src/extensions/webPlugin';
import type { WebPluginDefinition } from '../../src/web/types/webPlugin';

it('refuses a web plugin declaring minorModes, even nested in a scope', () => {
  const plugin = { id: 'old', sessions: { minorModes: [{ id: 'plan' }] } } as unknown as WebPluginDefinition;

  expect(() => defineWebPlugin(plugin)).toThrow("Web plugin 'old': minorModes was renamed to modes");
});

it('refuses a dock face gated by requiredMinorMode', () => {
  const plugin = {
    id: 'old',
    dockFaces: [{ id: 'face', requiredMinorMode: 'help' }],
  } as unknown as WebPluginDefinition;

  expect(() => defineWebPlugin(plugin)).toThrow("Web plugin 'old': requiredMinorMode was renamed to requiredMode");
});

it('keeps the current vocabulary', () => {
  const plugin = {
    id: 'new',
    modes: [],
    dockFaces: [{ id: 'face', requiredMode: 'help' }],
  } as unknown as WebPluginDefinition;

  expect(defineWebPlugin(plugin)).toBe(plugin);
});
