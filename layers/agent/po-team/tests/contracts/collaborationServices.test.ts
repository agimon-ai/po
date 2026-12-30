import { PO_BACKGROUND_WORK_CONTRACT, type PoBackgroundWorkService } from '@agimon-ai/po-core/backgroundWork';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PO_DELEGATION_CONTRACT, type PoDelegationService } from '../../src/exports/delegationApi';
import { PO_SUBAGENT_POLICY_CONTRACT, type PoSubagentPolicyService } from '../../src/exports/runtimeSubagentPolicy';

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

async function sessionScope(): Promise<PoServerScope> {
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  return scope;
}

const makeDelegation = (generation: string): PoDelegationService => ({
  sessionId: 'session-1',
  generation,
  request: async () => undefined,
  cancel: () => undefined,
});

describe('collaboration service contracts', () => {
  it('uses provider-owned contracts that retract with their bindings', async () => {
    const scope = await sessionScope();
    const backgroundWork: PoBackgroundWorkService = {
      generation: 'background-1',
      register: vi.fn(),
      snapshot: () => ({ items: [], errors: [] }),
    };
    const delegation = makeDelegation('delegation-1');
    const subagentPolicy: PoSubagentPolicyService = {
      generation: 'policy-1',
      register: vi.fn(),
    };
    const releases = [
      await scope.bind(PO_BACKGROUND_WORK_CONTRACT, backgroundWork),
      await scope.bind(PO_DELEGATION_CONTRACT, delegation),
      await scope.bind(PO_SUBAGENT_POLICY_CONTRACT, subagentPolicy),
    ];

    expect(scope.resolve(PO_BACKGROUND_WORK_CONTRACT)).toBe(backgroundWork);
    expect(scope.resolve(PO_DELEGATION_CONTRACT)).toBe(delegation);
    expect(scope.resolve(PO_SUBAGENT_POLICY_CONTRACT)).toBe(subagentPolicy);

    for (const release of releases) await release();
    expect(scope.resolve(PO_BACKGROUND_WORK_CONTRACT)).toBeUndefined();
    expect(scope.resolve(PO_DELEGATION_CONTRACT)).toBeUndefined();
    expect(scope.resolve(PO_SUBAGENT_POLICY_CONTRACT)).toBeUndefined();
  });

  it('restarts a following consumer when a provider unloads and is replaced', async () => {
    const scope = await sessionScope();
    const observed: string[] = [];
    const stop = scope.follow(PO_DELEGATION_CONTRACT, (service) => {
      observed.push(`bind:${service.generation}`);
      return () => observed.push(`unbind:${service.generation}`);
    });

    const first = await scope.bind(PO_DELEGATION_CONTRACT, makeDelegation('first'));
    await first();
    const second = await scope.bind(PO_DELEGATION_CONTRACT, makeDelegation('second'));
    await second();

    await vi.waitFor(() => expect(observed).toEqual(['bind:first', 'unbind:first', 'bind:second', 'unbind:second']));
    stop();
  });
});
