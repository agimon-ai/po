import { expect, it } from 'vitest';

import type { PoApiContext } from '../../src/schemas/packageApi';
import { fenceHostContext } from '../../src/services/hostServices/fence';

it('lets retired cleanup read inert identifiers and the home but no capabilities', () => {
  let open = true;
  const context = {
    scope: 'host',
    workspaceId: 'w1',
    homeDirectory: '/home/po',
    hubToken: 'secret',
    onNotice: () => undefined,
  } as unknown as PoApiContext;
  const fenced = fenceHostContext(context, () => open);
  const onNotice = fenced.onNotice;
  open = false;
  expect(fenced.homeDirectory).toBe('/home/po');
  expect(fenced.workspaceId).toBe('w1');
  expect(fenced.scope).toBe('host');
  expect(() => fenced.hubToken).toThrow('Host activation ended.');
  expect(() => fenced.onNotice).toThrow('Host activation ended.');
  expect(() => onNotice('late')).toThrow('Host activation ended.');
});
