import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { describe, expect, it } from 'vitest';

import { skillsGraph } from '../../../src/types/brainGraph';

describe('skills graph namespace conditions', () => {
  it('links a mode-gated namespace to its mode and shows its declared access', () => {
    const { graph } = skillsGraph(
      [],
      [],
      [
        {
          name: 'teamConfig',
          source: '@agimon-ai/po-team',
          summary: 'Team settings.',
          guide: 'codemode-how-to-team-config',
          when: PO_HELP_WHEN,
          access: { caller: 'main' },
        },
        {
          name: 'brain',
          source: '@agimon-ai/po-help',
          summary: 'Read the graph.',
          guide: 'codemode-how-to-brain',
          access: { caller: 'any', childScope: 'session-only', effect: 'read' },
        },
      ],
    );
    expect(graph.links).toContainEqual({
      source: 'namespace:teamConfig',
      target: 'mode:help',
      kinds: ['activated-by'],
      evidence: ['when'],
    });
    expect(graph.nodes.find(({ id }) => id === 'mode:help')).toMatchObject({ role: 'mode', label: 'help' });
    expect(graph.nodes.find(({ id }) => id === 'namespace:teamConfig')?.detail).toContain('Access: caller main.');
    expect(graph.nodes.find(({ id }) => id === 'namespace:brain')?.detail).toContain(
      'Access: caller any, child scope session-only, effect read.',
    );
    expect(
      graph.links.some(({ source, kinds }) => source === 'namespace:brain' && kinds.includes('activated-by')),
    ).toBe(false);
  });
});
