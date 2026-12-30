import { expect, it } from 'vitest';

import { serveSummary } from '../../src/services/serveSummary';

it('keeps piped output plain and describes the attached backend', () => {
  expect(serveSummary('1.2.3', 'dev', '/home', false, {}, { FORCE_COLOR: '1' })).toBe(
    'Po Web 1.2.3 | dev | attached remote | home: /home',
  );
});
it('wraps narrow terminals and honors color controls', () => {
  const render = (env: Record<string, string | undefined>) =>
    serveSummary('1.2.3', 'dev', '/home', true, { isTTY: true, columns: 25 }, env);
  expect(render({})).toContain('\x1b[1mPo Web');
  for (const env of [{ NO_COLOR: '1' }, { TERM: 'dumb' }, { FORCE_COLOR: '0' }])
    expect(render(env)).toBe('Po Web 1.2.3\n  dev\n  local\n  home: /home');
});
