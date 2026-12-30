import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { DockConversation } from '../../src/web/features/session/DockConversation';

vi.mock('../../src/web/features/session/Timeline', () => ({
  Timeline: (props: { dense?: boolean; showThinking?: boolean; renderTurn?: unknown }) =>
    createElement('div', {
      'data-testid': 'timeline-stub',
      'data-dense': String(props.dense),
      'data-thinking': String(props.showThinking),
      'data-turn': String(props.renderTurn !== undefined),
    }),
}));

it('renders the dense transcript, the About line, then the composer slot', () => {
  const Turn = () => null;
  const markup = renderToStaticMarkup(
    createElement(DockConversation, {
      label: 'review.png',
      renderTurn: Turn,
      composer: createElement('div', { 'data-testid': 'composer-slot' }),
    }),
  );

  expect(markup).toContain('data-dense="true"');
  expect(markup).toContain('data-thinking="false"');
  expect(markup).toContain('data-turn="true"');
  expect(markup).toContain('About review.png');
  const timeline = markup.indexOf('timeline-stub');
  const about = markup.indexOf('About review.png');
  const composer = markup.indexOf('composer-slot');
  expect(timeline).toBeLessThan(about);
  expect(about).toBeLessThan(composer);
});
