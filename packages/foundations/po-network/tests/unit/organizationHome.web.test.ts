import {
  HOME_GRID_SLOT,
  HOME_TAB_SLOT,
  parseHomeGridContribution,
  parseHomeTabContribution,
} from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { webPlugin } from '../../generated/web';

const fills = webPlugin.host?.fills ?? [];

it('adds an organization tab to Home and the tile that fills it', () => {
  const tab = fills.find(({ slot }) => slot === HOME_TAB_SLOT);
  const tile = fills.find(({ slot }) => slot === HOME_GRID_SLOT);
  expect(parseHomeTabContribution(tab?.data)?.title).toBe('Organization chart');
  expect(parseHomeGridContribution(tile?.data)?.tab).toBe(`${webPlugin.id}.${tab?.id}`);

  const draw = (props: object) => renderToStaticMarkup(createElement(tile!.component as never, props));
  expect(draw({ renderOrganizationChart: () => 'the chart' })).toBe('the chart');
  expect(draw({})).toContain('not available here');
});
