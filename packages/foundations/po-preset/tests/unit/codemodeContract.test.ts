import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createExtensionNamespace } from '../../src/services/extensionNamespace';
import { createModeNamespace } from '../../src/services/modeNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the Extension discovery contract', () => {
  const namespace = createExtensionNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});

it('checks the Mode discovery contract', () => {
  const namespace = createModeNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
