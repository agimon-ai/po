import { describe, expect, it } from 'vitest';

import { SessionDocKindCollisionError } from '../../src/dataTypes/sessionDocErrors';
import { PO_SESSION_DOCS_CONTRACT } from '../../src/schemas/sessionDocs';
import { createSessionDocRegistry } from '../../src/services/sessionDocs';

// The shape definePluginDoc tokens have; po-agent's dist may predate definePluginDoc in this workspace.
const doc = (_owner: string, kind: string) => ({ definition: { kind } });

describe('session document registry', () => {
  it('is a session-scoped contract', () => {
    expect(PO_SESSION_DOCS_CONTRACT.scope).toBe('session');
  });

  it('registers plugin kinds and refuses a kind another plugin owns, all or nothing', () => {
    const registry = createSessionDocRegistry();
    registry.register('@agimon-ai/po-task', [doc('@agimon-ai/po-task', 'po-task.board')]);
    // The same owner may register again.
    registry.register('@agimon-ai/po-task', [doc('@agimon-ai/po-task', 'po-task.board')]);
    expect(() =>
      registry.register('@agimon-ai/po-team', [
        doc('@agimon-ai/po-team', 'po-team.roster'),
        { definition: { kind: 'po-task.board' } },
      ]),
    ).toThrow(SessionDocKindCollisionError);
    expect(registry.owner('po-team.roster')).toBeUndefined();
    expect(registry.list()).toEqual([{ kind: 'po-task.board', ownerPackage: '@agimon-ai/po-task' }]);
  });

  it('keeps registries per session', () => {
    const first = createSessionDocRegistry();
    first.register('a', [{ definition: { kind: 'a.doc' } }]);
    expect(createSessionDocRegistry().owner('a.doc')).toBeUndefined();
  });
});
