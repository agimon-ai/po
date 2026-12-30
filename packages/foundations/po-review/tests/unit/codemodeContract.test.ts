import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createReviewNamespace } from '../../src/services/reviewNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the Review discovery contract', () => {
  const namespace = createReviewNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
