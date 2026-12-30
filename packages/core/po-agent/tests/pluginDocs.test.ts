import { describe, expect, it } from 'vitest';

import {
  checkPluginDocKind,
  definePluginDoc,
  definePluginDocFamily,
  PluginDocKindError,
  pluginDocPrefix,
} from '../src/exports';

describe('definePluginDoc', () => {
  it('accepts a kind under the owner package prefix and drops the owner fields', () => {
    const token = definePluginDoc({
      owner: '@agimon-ai/po-task',
      kind: 'po-task.board',
      version: 1,
      scope: 'session',
      initial: () => ({ items: [] }),
      checkpointWhen: () => true,
    });
    expect(token.definition.kind).toBe('po-task.board');
    expect('owner' in token.definition).toBe(false);
    const family = definePluginDocFamily({
      owner: 'po-task',
      kind: 'po-task.card.state',
      version: 1,
      family: true,
      scope: 'task',
      initial: (seed: string) => ({ seed }),
      checkpointWhen: () => true,
    });
    expect(family.definition.family).toBe(true);
  });

  it('rejects kinds outside the prefix and po.* kinds without the core flag', () => {
    const doc = (kind: string, core?: true) =>
      definePluginDoc({
        owner: '@agimon-ai/po-task',
        ...(core ? { core } : {}),
        kind,
        version: 1,
        scope: 'session',
        initial: () => ({}),
        checkpointWhen: () => true,
      });
    for (const bad of ['po-team.board', 'po-task', 'po-task.Board', 'po-taskboard', 'po.queue']) {
      expect(() => doc(bad)).toThrow(PluginDocKindError);
    }
    expect(doc('po.queue.held', true).definition.kind).toBe('po.queue.held');
    expect(() => doc('po.Bad', true)).toThrow(PluginDocKindError);
  });

  it('derives the prefix from the package name', () => {
    expect(pluginDocPrefix('@agimon-ai/po-calendar')).toBe('po-calendar');
    expect(pluginDocPrefix('po-calendar')).toBe('po-calendar');
    expect(() => pluginDocPrefix('@scope/Bad_Name')).toThrow(PluginDocKindError);
    expect(checkPluginDocKind('po-calendar.events', { owner: 'po-calendar' })).toBe('po-calendar.events');
  });
});
