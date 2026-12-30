import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createModelTierAdminNamespace, createModelTiersNamespace } from '../../src/services/modelTiersNamespace';
import { createPromptAdminNamespace, createPromptsNamespace } from '../../src/services/promptsNamespace';
import { createWakeAdminNamespace } from '../../src/services/wakeAdmin';
import { createWakeNamespace } from '../../src/services/wakeNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the WakeAdmin discovery contract', () => {
  const namespace = createWakeAdminNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});

it('checks the Wake discovery contract', () => {
  const namespace = createWakeNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});

it('meets the modelTiers discovery contract', () => {
  const namespace = createModelTiersNamespace(tierOptions);
  assertCodemodeContract({ namespace, run });
});

it('meets the modelTierAdmin discovery contract', () => {
  const namespace = createModelTierAdminNamespace(tierOptions);
  assertCodemodeContract({ namespace, run });
});

const tierOptions = {
  sessionId: 's',
  agent: { assertActive: () => undefined, context: { selection: { state: { mode: ['help'] } } } } as never,
  service: () => undefined,
  store: () => undefined,
};

it('meets the prompts discovery contract', () => {
  assertCodemodeContract({ namespace: createPromptsNamespace(promptOptions), run });
});

it('meets the promptAdmin discovery contract', () => {
  assertCodemodeContract({ namespace: createPromptAdminNamespace(promptOptions), run });
});

const promptOptions = {
  sessionId: 's',
  agent: tierOptions.agent,
  service: () => undefined,
};
