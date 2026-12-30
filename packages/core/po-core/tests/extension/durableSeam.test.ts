import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const sourceDirectory = path.resolve(import.meta.dirname, '../../src');

// The Durable seam's consumers. Transaction-owning adapters (child lanes, transcript pages, the Worker
// composition) keep the raw handles; these files go through DirectHarnessDurableOperations only.
const SEAM_CONSUMERS = [
  'server/headlessHub.ts',
  'server/headlessHubHelpers.ts',
  'server/headlessHubTypes.ts',
  'server/headlessHubApi.ts',
  'server/headlessHubApiScopes.ts',
  'server/headlessHubApiSessions.ts',
  'server/headlessHubChannels.ts',
  'server/headlessHubCommunication.ts',
  'server/headlessHubCore.ts',
  'server/headlessHubLifecycle.ts',
  'server/headlessHubMentions.ts',
  'server/headlessHubPolicy.ts',
  'server/headlessHubRegister.ts',
  'server/headlessHubRegisterFrames.ts',
  'server/headlessHubRegisterProfile.ts',
  'server/headlessHubRegisterState.ts',
  'server/headlessHubScopes.ts',
  'server/headlessHubState.ts',
  'systems/main/adapters/headlessSessionHost.ts',
  'systems/main/adapters/headlessSessionHostSupport.ts',
  'systems/main/adapters/headlessSessionComposition.ts',
  'systems/main/adapters/headlessSessionState.ts',
  'systems/main/adapters/headlessSessionPrompt.ts',
  'systems/main/adapters/headlessSessionRuntimeOptions.ts',
  'systems/main/adapters/headlessSessionServices.ts',
  'systems/main/adapters/headlessSessionExecution.ts',
  'systems/main/adapters/headlessSessionMcp.ts',
  'systems/main/adapters/headlessSessionTools.ts',
  'systems/main/adapters/headlessSessionPackages.ts',
  'systems/main/adapters/headlessSessionSurfaces.ts',
  'systems/main/adapters/headlessSessionApi.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/index.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/bridgedSessionManager.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/headlessUiContext.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/hostHelpers.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/hostTypes.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/providerExtensions.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/hostState.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/hostEvents.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/hostActions.ts',
  '../../../foundations/po-pi-extension/src/services/piExtensionHost/hostContext.ts',
];
const RAW_HANDLE = /\bruntime\??\.(session|harness|lane)\b/gu;

describe('Durable seam', () => {
  it('matches raw handle reach-through', () => {
    expect('runtime.harness.commit runtime?.lane.id runtime.sessionId'.match(RAW_HANDLE)).toEqual([
      'runtime.harness',
      'runtime?.lane',
    ]);
  });

  it('keeps the hub, session host and extension bridge off the raw Session, Harness and Conversation', async () => {
    const violations: string[] = [];
    for (const file of SEAM_CONSUMERS) {
      const lines = (await readFile(path.join(sourceDirectory, file), 'utf8')).split('\n');
      lines.forEach((line, index) => {
        for (const match of line.matchAll(RAW_HANDLE)) violations.push(`${file}:${String(index + 1)} ${match[0]}`);
      });
    }
    expect(violations).toEqual([]);
  });
});
