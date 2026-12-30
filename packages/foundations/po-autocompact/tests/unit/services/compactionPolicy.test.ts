import { expect, it } from 'vitest';

import { parseCheckpointDecision } from '../../../src/services/compactionPolicy';

const yes = '<shouldCompact>true</shouldCompact>';
const no = '<shouldCompact>false</shouldCompact>';

it.each([
  '',
  '## Goal\n' + yes,
  yes + no,
  yes + yes,
  no + '\n## Goal\n</shouldCompact>',
  yes + '<shouldCompact',
  '<shouldCompact>maybe</shouldCompact>',
  '<shouldCompact>true',
])('rejects an ambiguous or missing decision: %s', (response) => {
  expect(parseCheckpointDecision(response).shouldCompact).toBeUndefined();
});

it('accepts one leading decision after whitespace', () => {
  expect(parseCheckpointDecision(' \n' + no + '\n## Goal')).toEqual({ shouldCompact: false, summary: '## Goal' });
});
