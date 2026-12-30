import { expect, it } from 'vitest';

import * as runner from '../../src/services/computerScriptRunner';
import * as edgeRunner from '../../src/services/computerScriptRunner/index.edge';

it('keeps the worker script runner exports aligned with the desktop host', () => {
  expect(Object.keys(edgeRunner).sort()).toEqual(Object.keys(runner).sort());
});
