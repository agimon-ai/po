import { Check } from 'typebox/value';
import { expect, it } from 'vitest';

import { actorTool, validatedCall } from '../src/services/fastComputerUse/provider';

const decide = (payload: unknown) => ({ name: 'decide', arguments: payload });
it('offers one action with no classifier and no actions on exhausted reads', () => {
  const schema = actorTool(['press:e1']);
  expect(schema.name).toBe('decide');
  expect(schema.parameters.properties).not.toHaveProperty('pick');
  expect(Check(schema.parameters, { sure: 90, fact: 'visible', action: { kind: 'type', expect: 'changed' } })).toBe(
    false,
  );
  expect(actorTool([]).parameters.properties).not.toHaveProperty('action');
  expect(Check(actorTool([]).parameters, { ask: 'Which?', sure: 90 })).toBe(true);
  // A missing number would pass for certainty.
  expect(Check(actorTool([]).parameters, { ask: 'Which?' })).toBe(false);
});
it('never offers the current goal as its own revision', () => {
  expect(actorTool(['press:e1']).parameters.properties).toHaveProperty('goal');
  expect(actorTool(['press:e1'], false).parameters.properties).not.toHaveProperty('goal');
});
it('constrains navigation targets to aliases from this observation', () => {
  const schema = actorTool(['press:e1_1', 'focus:e1_1', 'press:e1_2']).parameters;
  const valid = (elementRef: string) =>
    Check(schema, { sure: 90, fact: 'Home', action: { kind: 'press', elementRef, expect: 'Plugins' } });
  expect(valid('e1_1')).toBe(true);
  expect(valid('Plugins')).toBe(false);
});

it('describes each action field in the serialized provider schema', () => {
  const schema = JSON.parse(JSON.stringify(actorTool(['press:e1_2']).parameters));
  for (const field of Object.values(schema.properties.action.properties))
    expect(field).toHaveProperty('description', expect.any(String));
});
it('feeds back validation once and never retries a missing response', async () => {
  for (const scenario of ['fixed', 'invalid', 'cancelled']) {
    const prompts: string[] = [];
    const result = await validatedCall(
      async (feedback) => {
        prompts.push(feedback);
        return scenario === 'cancelled'
          ? undefined
          : [decide(feedback && scenario === 'fixed' ? { reply: 'ok', sure: 90 } : { pick: 'Z' })];
      },
      (calls) => (Check(actorTool([]).parameters, calls[0]?.arguments) ? { reply: 'ok' } : 'invalid_decision'),
    );
    expect(prompts).toHaveLength(scenario === 'cancelled' ? 1 : 2);
    if (prompts.length === 2) expect(prompts[1]).toContain('invalid_decision');
    expect(result).toEqual(scenario === 'fixed' ? { reply: 'ok' } : undefined);
  }
});
