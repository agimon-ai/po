import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createArtifactAdminNamespace } from '../../src/services/artifactAdmin/namespace';
import { createArtifactNamespace } from '../../src/services/artifactNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the ArtifactAdmin discovery contract', () => {
  const namespace = createArtifactAdminNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});

it('checks the Artifact discovery contract', () => {
  const namespace = createArtifactNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
