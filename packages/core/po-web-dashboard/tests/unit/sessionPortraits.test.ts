import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import { ComposerPortrait } from '../../src/web/features/session/quiet/ComposerPortrait';
import { QuietPortrait } from '../../src/web/features/session/quiet/QuietPortrait';
import { applySessionsSnapshot, resetSessions, sessionsStore } from '../../src/web/stores/sessionsStore';
import { resetSessionStores } from '../../src/web/stores/sessionStore';

const ID = 'portrait-session';

function activate(summary: Record<string, unknown>) {
  applySessionsSnapshot({
    sessions: [
      {
        id: ID,
        name: 'Helper',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        attach: 'attached',
        ...summary,
      },
    ],
  } as Parameters<typeof applySessionsSnapshot>[0]);
  sessionsStore.setState((state) => ({ ...state, activeId: ID }));
}

const quiet = () => renderToStaticMarkup(createElement(QuietPortrait, { identity: undefined, streaming: false }));
const composer = () => renderToStaticMarkup(createElement(ComposerPortrait, {}));

afterEach(() => {
  resetSessionStores();
  resetSessions();
});

describe('session portraits', () => {
  it('draws circular portraits with a ring and corner mark for an assistant session', () => {
    // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
    activate({ bot: {} });
    const reply = quiet();
    expect(reply).toContain('data-portrait-shape="circle"');
    expect(reply).toContain('rounded-full');
    expect(reply).toContain('ring-po-edge-green');
    expect(reply).toContain('assistant-portrait-mark');
    const small = composer();
    expect(small).toContain('data-portrait-shape="circle"');
    expect(small).toContain('rounded-full');
  });

  it('treats a coordinator session as an assistant', () => {
    activate({ sessionProvenance: 'coordinator' });
    expect(quiet()).toContain('data-portrait-shape="circle"');
    expect(composer()).toContain('data-portrait-shape="circle"');
  });

  it('keeps plain circles for an ordinary session', () => {
    activate({});
    const reply = quiet();
    expect(reply).toContain('data-portrait-shape="circle"');
    expect(reply).not.toContain('assistant-portrait-mark');
    const small = composer();
    expect(small).toContain('data-portrait-shape="circle"');
    expect(small).toContain('rounded-full');
  });
});
