import { describe, expect, it } from 'vitest';

import { bounds } from '../../src/extensions/(frontend)/template/_views/Journey.fixture';
import {
  cast,
  identify,
  navigate,
  type Navigation,
} from '../../src/extensions/(frontend)/template/_views/JourneyNavigation.fixture';

function start(count = 5): Navigation {
  return { sessions: cast(count), location: { id: null, sheets: [] }, revision: 0, ready: 0, drafts: {} };
}
function choose(state: Navigation, id: string | null) {
  return navigate(state, { type: 'visit', location: { id, sheets: [] } });
}

describe('continuous camp', () => {
  it('rejects stale readiness, drafts and run actions while retargeting Po to Mira to Tuck', () => {
    const po = navigate(choose(start(), 'po'), { type: 'draft', id: 'po', text: 'notes' });
    const mira = choose(po, 'mira');
    expect(identify(mira)).toMatchObject({ recipient: 'Opening Mira · Design review…', draft: '' });
    const tuck = choose(mira, 'tuck');
    expect(navigate(tuck, { type: 'ready', revision: mira.revision })).toBe(tuck);
    expect(navigate(tuck, { type: 'draft', id: 'mira', text: 'old' })).toBe(tuck);
    expect(navigate(tuck, { type: 'running', id: 'tuck', value: false })).toBe(tuck);
    const ready = navigate(tuck, { type: 'ready', revision: tuck.revision });
    expect(identify(ready).recipient).toBe('Tuck · Build');
    expect(identify(choose(ready, 'po'))).toMatchObject({ recipient: 'Opening Po · Camp notes…', draft: 'notes' });
    const camp = choose(tuck, null);
    expect(identify(navigate(camp, { type: 'ready', revision: tuck.revision })).recipient).toBe('');
  });
  it.each([0, 1, 5, 8, 9, 10, 100])('keeps unique identities for %i sessions', (count) => {
    const state = start(count);
    const labels = state.sessions.map((row) => identify(choose(state, row.id)).recipient);
    expect(new Set(labels).size).toBe(count);
    expect(choose(state, 'unknown')).toBe(state);
  });
  it('keeps queue subject independent of chat, creates once and opens first', () => {
    const chat = choose(start(), 'po');
    const queue = navigate(chat, {
      type: 'visit',
      location: { id: 'po', sheets: [{ panel: 'queue', subject: 'mira' }] },
    });
    expect(identify(queue)).toMatchObject({ selected: { id: 'po' }, subject: { id: 'mira' } });
    const session = { id: 'new', assistant: 'Ari', profile: 'custom', title: 'Camp', running: false };
    const once = navigate(queue, { type: 'create', session });
    expect(once.sessions[0]).toEqual(session);
    expect(identify(once)).toMatchObject({ selected: session, panel: null });
    expect(navigate(once, { type: 'create', session })).toBe(once);
  });
  it.each([
    [390, 844],
    [390, 400],
    [700, 600],
    [767, 600],
    [1440, 900],
  ])('reserves space at %ix%i', (w, h) => {
    const { compact, chatSize, dockHeight } = bounds(w, h);
    expect((compact ? h - dockHeight : w) - chatSize).toBeGreaterThan(72);
  });
});
