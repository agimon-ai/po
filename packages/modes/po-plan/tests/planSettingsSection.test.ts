import { describe, expect, it } from 'vitest';

import { createPlanSettingsSection } from '../src/extensions/(frontend)/_lib/planSettings';

describe('plan settings section', () => {
  const section = createPlanSettingsSection((_key, fallback) => fallback);
  const byId = new Map(section.fields.map((field) => [field.id, field]));

  it.each([
    ['main.model', 'main', 'Session model'],
    ['subagents.model', 'subagents', "Team's choice"],
  ])('draws %s as a Model choice with no default tier', (id, agent, inheritLabel) => {
    const field = byId.get(id);
    expect(field).toMatchObject({
      kind: 'model',
      keyPath: ['modes', 'planning', agent, 'model'],
      thinkingKeyPath: ['modes', 'planning', agent, 'thinking'],
      inheritLabel,
    });
    expect(field?.defaultTier).toBeUndefined();
  });

  it('folds each thinking key into its model field', () => {
    expect(byId.has('main.thinking')).toBe(false);
    expect(byId.has('subagents.thinking')).toBe(false);
    expect(byId.get('plansdirectory')).toMatchObject({ kind: 'text' });
  });
});
