import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createScaffoldNamespace, createScaffoldAuthorNamespace } from '../../src/services/scaffoldNamespace';

const run = {
  assertAvailable() {},
  sessionId: 's',
  caller: 'main',
  signal: new AbortController().signal,
  onDispose() {},
} as const;

it('checks the Scaffold discovery contract', () => {
  const namespace = createScaffoldNamespace(run as never);
  assertCodemodeContract({
    namespace,
    exceptions: [
      {
        member: 'list',
        fieldPath: '$[].templates[].variablesSchema.*',
        reason: 'Each scaffold supplies its own variable schema.',
      },
      { member: 'list', fieldPath: '$[].variablesSchema.*', reason: 'Each scaffold supplies its own variable schema.' },
    ],
    run,
  });
});

it('checks the ScaffoldAuthor discovery contract', () => {
  const namespace = createScaffoldAuthorNamespace(run as never);
  assertCodemodeContract({
    namespace,
    exceptions: [
      {
        member: 'read',
        fieldPath: '$.draft.sampleVariables.*',
        reason: 'Sample values depend on the template variable schema.',
      },
    ],
    run,
  });
});
