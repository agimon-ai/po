import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import * as journey from '../../src/web/components/AccountJourney.stories';

it('withholds invitation actions from the wrong account', () => {
  const wrong = renderToStaticMarkup(journey.WrongAccount.render());
  expect(wrong).toContain('Switch account');
  expect(wrong).not.toContain('Accept');
});

it.each([
  [journey.ElegantOff, journey.ElegantOn],
  [journey.AdvancedCompactOff, journey.AdvancedCompactOn],
  [journey.DesktopOff, journey.DesktopOn],
])('keeps menu and Home in agreement %#', (off, on) => {
  const before = renderToStaticMarkup(off.render());
  expect(before.split('Remote access off')).toHaveLength(3);
  expect(before).not.toContain('View selected sessions');
  const after = renderToStaticMarkup(on.render());
  expect(after.split('Remote access on')).toHaveLength(3);
  expect(after).toContain('View selected sessions');
});

it('disables every switch action while awaiting stop confirmation', () => {
  const html = renderToStaticMarkup(journey.StopPending.render());
  expect(html.match(/<button[^>]*disabled/g)).toHaveLength(3);
  expect(html).toContain('still in Acme Cloud');
});
