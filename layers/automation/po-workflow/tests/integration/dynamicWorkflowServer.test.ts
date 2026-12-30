import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_PACKAGE_RESOURCE_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import resourceFile from '../../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-workflow.server';
import helpFile from '../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-workflow.server';
import { mountWorkflowTracker } from '../../src/services/workflowTracker';

it('registers the pinned guide and namespace, seeds session state and disposes registrations', async () => {
  const pkgRes = nodePackageResource;
  const resource = Effect.runSync(resourceFile.make.pipe(Effect.provideService(PO_PACKAGE_RESOURCE_CONTRACT, pkgRes)));
  const help = Effect.runSync(helpFile.make.pipe(Effect.provideService(PO_PACKAGE_RESOURCE_CONTRACT, pkgRes)));
  const scope = await PoServerScope.open('session');
  const registration = { dispose: vi.fn() };
  const register = vi.fn(() => registration);
  const publish = vi.fn();
  await scope.bind(PO_CODEMODE_CONTRACT, {
    register,
    list: () => [],
    subscribe: () => () => {},
    registerScripts: () => registration,
    listScripts: () => [],
  });
  const dispose = await mountWorkflowTracker({
    scope: scope.service(),
    sessionId: 'session',
    signal: new AbortController().signal,
    publish,
  });
  expect(resource).toMatchObject({ name: 'codemode-how-to-workflow', pinned: true, kind: 'skill' });
  expect(resource).not.toHaveProperty('when');
  expect(help).toMatchObject({ name: 'help-how-to-workflow', kind: 'skill', pinned: false, when: PO_HELP_WHEN });
  expect(register).toHaveBeenCalledWith('@agimon-ai/po-workflow', expect.objectContaining({ name: 'dynamicWorkflow' }));
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ version: 1, sessionId: 'session', runs: [] }));
  await dispose();
  await scope.dispose();
  expect(registration.dispose).toHaveBeenCalled();
});
