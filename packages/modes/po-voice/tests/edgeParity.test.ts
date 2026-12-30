import { expect, it } from 'vitest';

import * as host from '../src/extensions/(backend)/root.server';
import * as edgeHost from '../src/extensions/(backend)/root.server.edge';
import * as session from '../src/extensions/workspaces/sessions/(backend)/root.server';
import * as edgeSession from '../src/extensions/workspaces/sessions/(backend)/root.server.edge';
import * as dependencies from '../src/services/voiceServer/sync';
import * as edgeDependencies from '../src/services/voiceServer/sync.edge';

it('keeps voice root and dependency exports aligned without starting either host', () => {
  expect(Object.keys(edgeHost).sort()).toEqual(Object.keys(host).sort());
  expect(Object.keys(edgeSession).sort()).toEqual(Object.keys(session).sort());
  expect(Object.keys(edgeDependencies).sort()).toEqual(Object.keys(dependencies).sort());
});
