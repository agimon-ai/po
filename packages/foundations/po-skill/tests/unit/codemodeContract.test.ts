import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createSkillNamespace } from '../../src/services/skillNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the Skill discovery contract', () => {
  const namespace = createSkillNamespace({ context: run } as never, {} as never, {} as never);
  assertCodemodeContract({ namespace, run });
});
