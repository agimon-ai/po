// @vitest-environment jsdom
import type { WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import { sessionsStore } from '@agimon-ai/po-web-dashboard';
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';

import { ElegantRail } from '../../src/extensions/(frontend)/template/_components/ElegantRail';

beforeEach(() => sessionsStore.setState((state) => ({ ...state, hydrated: true })));

function card(markup: string, id: string): string {
  const start = markup.indexOf('data-testid="session-card-' + id + '"');
  expect(start).toBeGreaterThan(-1);
  const next = markup.indexOf('data-testid="session-card-', start + 1);
  return markup.slice(start, next === -1 ? undefined : next);
}

const workspaces: WebTemplateRailWorkspace[] = [
  {
    id: 'home',
    kind: 'session',
    name: 'Home',
    root: '/server/session-workspace',
    available: true,
    legacy: false,
    sessions: [
      railSession({ id: 'po', name: 'Po', ordinal: 1, assistant: true, coordinator: true, status: 'idle' }),
      railSession({ id: 'general', name: 'Plan a weekend', ordinal: 2, status: 'idle' }),
    ],
  },
  {
    id: 'repo',
    name: 'repo',
    root: '/workspace/repo',
    available: true,
    legacy: false,
    sessions: [
      railSession({ id: 'lead', name: 'Lead', ordinal: 3, assistant: true, coordinator: true, status: 'idle' }),
      railSession({ id: 'helper', name: 'Helper', ordinal: 4, assistant: true, status: 'idle' }),
      railSession({
        id: 'sleepy',
        name: 'Sleepy',
        ordinal: 5,
        assistant: true,
        dormant: true,
        wakePeriodMs: 3_600_000,
        status: 'asleep',
      }),
      railSession({ id: 'plain', name: 'Plain', ordinal: 6, status: 'idle' }),
    ],
  },
];

function render(): string {
  return renderToStaticMarkup(<ElegantRail rail={templateRailStub({ workspaces }).rail} onClose={() => undefined} />);
}

describe('Elegant rail assistant cues', () => {
  it('keeps role names accessible without visible role icons', () => {
    const markup = render();
    expect(card(markup, 'lead')).toContain('rounded-full');
    expect(markup).not.toContain('session-role-badge');
    expect(card(markup, 'helper')).toContain('class="sr-only">Assistant<');
    expect(card(markup, 'lead')).toContain('class="sr-only">Coordinator<');
    expect(markup).not.toContain('assistant-mark');
    const plain = card(markup, 'plain');
    expect(plain).not.toContain('session-role-badge');
    expect(plain).not.toContain('assistant-mark');
    expect(plain).not.toContain('squircle');
  });

  it('retains the wake period without a dormant ring on a sleeping assistant', () => {
    const sleepy = card(render(), 'sleepy');
    expect(sleepy).not.toContain('data-testid="agent-avatar-dormant"');
    expect(sleepy).toContain('title="Wakes every 1h"');
  });

  it('avoids duplicate Home role text', () => {
    const markup = render();
    expect(card(markup, 'po')).not.toContain('Home assistant');
    expect(card(markup, 'general')).not.toContain('Home assistant');
    expect(card(markup, 'helper')).not.toContain('Home assistant');
  });

  it('keeps roles off workspace titles and keeps the new-session and menu buttons', () => {
    const markup = render();
    const header = markup.slice(
      markup.indexOf('data-testid="workspace-group-repo"'),
      markup.indexOf('session-card-lead'),
    );
    expect(markup).not.toContain('workspace-coordinator-chip-');
    expect(header).not.toContain('session-role-badge');
    expect(card(markup, 'po')).toContain('class="sr-only">Coordinator<');
    expect(header).toContain('data-testid="workspace-new-session-repo"');
    expect(header).toContain('data-testid="workspace-menu-repo"');
  });
});

const who = {
  name: 'Mira Alexandria Montgomery-Featherstonehaugh of the Northern Region',
  role: 'Director of International Enterprise Sales and Customer Success',
  initials: 'MA',
};

it('shows a long name and position in full to a screen reader, and initials without a picture', () => {
  const workspace = workspaces[1]!;
  const sessions = [railSession({ id: 'mira', name: 'Q3 plan', assistant: true, status: 'idle', identity: who })];
  const rail = templateRailStub({ workspaces: [{ ...workspace, sessions }] }).rail;
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(<ElegantRail rail={rail} onClose={() => undefined} />);
  const row = container.querySelector('[data-testid="session-card-mira"]');
  expect(row?.textContent).toContain(who.name);
  expect(row?.querySelector('[data-testid="session-role"]')?.textContent).toBe(who.role);
  expect(row?.textContent).toContain(who.initials);
  // The session title moves to the name's tooltip.
  expect(row?.querySelector('[title="Q3 plan"]')?.textContent).toBe(who.name);
  expect(row?.querySelector('[aria-hidden="true"] [data-testid="session-role"]')).toBeNull();
  // The position replaces the hidden role text, so it is never read twice.
  expect(row?.querySelector('.sr-only')?.textContent).not.toBe('Assistant');
});
