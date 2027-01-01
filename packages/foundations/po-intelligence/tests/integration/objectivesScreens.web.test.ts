// @vitest-environment jsdom
import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The phone components need a device, so plain elements stand in for them. Everything above them is the real screen.
vi.mock('react-native', () => {
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ScrollView: box,
    View: box,
    Text: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  };
});
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}) },
  useUnistyles: () => ({ theme: { scheme: 'light' } }),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  type Press = { children?: ReactNode; disabled?: boolean; onPress?: () => void };
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  const press = ({ children, disabled, onPress }: Press) =>
    createElement('button', { disabled, onClick: onPress }, children);
  return {
    AgentAvatar: () => null,
    Badge: box,
    Button: press,
    Panel: box,
    SectionLabel: box,
    LoadingState: ({ label }: { label: string }) => createElement('p', null, label),
    EmptyState: (props: { title: string; description: string; action?: { label: string; onAction: () => void } }) =>
      createElement(
        'div',
        null,
        props.title,
        props.description,
        props.action && createElement('button', { onClick: props.action.onAction }, props.action.label),
      ),
    InfoStrip: (props: { message: string; actionLabel?: string; onAction?: () => void }) =>
      createElement(
        'div',
        null,
        props.message,
        props.actionLabel && createElement('button', { onClick: props.onAction }, props.actionLabel),
      ),
    ListRow: (props: { title: string; description: string; trailing?: ReactNode; onPress?: () => void }) =>
      createElement('button', { onClick: props.onPress }, props.title, ' ', props.description, props.trailing),
    fontOf: (value: string) => value,
  };
});
vi.mock('../../src/extensions/(frontend)/_components/Corrections.native', () => ({ Corrections: () => null }));

import * as web from '../../src/extensions/(frontend)/_components/ObjectivesSurfaces';
import * as phone from '../../src/extensions/(frontend)/_components/ObjectivesSurfaces.native';
import { decisionItem } from '../../src/extensions/(frontend)/_lib/objectivesModel';
import { createObjectiveBook } from '../../src/services/objectiveBook';
import type { ObjectiveDraft, ObjectiveKey } from '../../src/services/objectiveBook/type';
import { createObjectivesApi } from '../../src/services/objectivesApi';
import { objectiveBookDatabase } from '../objectiveBookDatabase';

type Transport = (input: string, init?: RequestInit) => Promise<Response>;
const LOCAL = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
const REFRESH_MS = 60_000;
const key: ObjectiveKey = { ownerType: 'position', ownerId: 'rep', objectiveId: 'calls' };
const draft: ObjectiveDraft = {
  measure: 'Follow-ups',
  unit: 'calls',
  kind: 'count',
  startValue: 0,
  target: 10,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'daily', timeZone: 'UTC' },
};

const cleanup: (() => unknown)[] = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** One device showing one screen. */
function device(Screen: unknown, props: Record<string, unknown>) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  act(() => root.render(createElement(Screen as ComponentType<Record<string, unknown>>, props)));
  cleanup.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  const text = () => container.textContent ?? '';
  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.includes(label));
  return {
    text,
    button,
    rows: () => Array.from(container.querySelectorAll('button'), (node) => node.textContent ?? ''),
    press: (label: string) => act(async () => button(label)!.click()),
    shows: (expected: string) =>
      vi.waitFor(async () => {
        await act(async () => undefined);
        expect(text()).toContain(expected);
      }),
  };
}

/** The real book behind the real routes, with one decision that waits for the owner. */
async function computer() {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const rep = {
    id: 'rep',
    title: 'Sales rep',
    workspaceId: 'sales',
    role: 'member',
    holderSessionId: 'rep-session',
    tenure: 1,
    tenureOpen: true,
    revision: 1,
  } as PoPosition;
  const positions = {
    list: () => [rep],
    verifyCaller: () => ({ ok: true, position: rep }),
    route: () => ({ steps: [], skipped: [], endedBy: 'top' }),
  } as unknown as PoPositionsService;
  const book = createObjectiveBook({ connection, positions: () => positions, now: () => Date.now() });
  await book.apply([{ kind: 'create', key, draft }], { reason: 'Agreed.', approvedBy: 'owner' });
  const decision = await book.decisions.propose(
    { sessionId: 'rep-session', main: true },
    { kind: 'change', key, expectedRevision: 1, draft: { ...draft, target: 14 } },
    'Demand grew.',
  );
  const api = createObjectivesApi(
    () => ({ ...book, alerts: { read: async () => [] } }),
    () => [rep],
    () => 'Mira',
  );
  const request: Transport = async (input, init = {}) => {
    const path = input.slice(input.indexOf('/objectives') + '/objectives'.length);
    const { method, body } = init;
    const headers = { ...Object.fromEntries(new Headers(init.headers)), ...LOCAL };
    return api.fetch(new Request('http://po' + path, { method, headers, ...(body ? { body } : {}) }));
  };
  return { book, decision, request };
}

const lists =
  (decisions: unknown[], views: unknown[], positions: unknown[] = []): Transport =>
  async (input) =>
    Response.json(input.endsWith('/views') ? { views, positions } : { decisions, positions });

describe.each([
  ['web', web],
  ['phone', phone],
] as const)('objectives on the %s', (_name, screens) => {
  it.each(['ObjectivesTile', 'ObjectivesPage'] as const)('says what fills an empty %s', async (name) => {
    const screen = device(screens[name], { dashboardApi: { request: lists([], []) }, openPage: vi.fn() });
    expect(screen.text()).toContain('Loading objectives');
    await screen.shows('No pages yet');
  });

  it('replaces old results when a refresh fails, and shows them again on request', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const good = lists([], [{ positionId: 'rep', tenure: 1, viewId: 'today', title: 'Today', createdAt: 1 }]);
    const request = vi.fn(good);
    const screen = device(screens.ObjectivesTile, { dashboardApi: { request }, openPage: vi.fn() });
    await screen.shows('Today');
    request.mockImplementation(async () => Response.json({ error: 'x' }, { status: 503 }));
    await act(async () => vi.advanceTimersByTime(REFRESH_MS));
    await screen.shows("Couldn't load objectives");
    expect(screen.text()).not.toContain('Today');
    request.mockImplementation(good);
    await screen.press('Try again');
    await screen.shows('Today');
  });

  it('shows alerts and reports beside decisions, and opens a report', async () => {
    const start = Date.UTC(2026, 11, 21);
    const positions = [{ id: 'rep', title: 'Sales rep', workspaceId: 'sales', holder: { name: 'Mira', tenure: 1 } }];
    const report = { positionId: 'rep', start, end: start + 86_400_000, timeZone: 'UTC' };
    const number = { measure: 'Follow-ups', unit: 'calls', target: 10, value: 3 };
    const request: Transport = async (input) => {
      if (input.endsWith('/overview'))
        return Response.json({
          alerts: [{ alertId: 'a', positionId: 'rep', kind: 'missed', since: start, number }],
          reports: [report],
          positions,
        });
      if (input.endsWith('/reports/rep/' + start))
        return Response.json({
          report,
          rows: [{ positionId: 'rep', title: 'Sales rep', health: 'steady', numbers: [number] }],
          positions,
        });
      return lists([], [], positions)(input);
    };
    const openPage = vi.fn();
    const list = device(screens.ObjectivesPage, { dashboardApi: { request }, openPage });
    await list.shows('Mira missed a target');
    await list.press('Sales rep');
    const item = 'report:rep:' + start;
    expect(openPage).toHaveBeenCalledWith('objectives', item);
    const opened = device(screens.ObjectivesPage, { dashboardApi: { request }, openPage, pageItemId: item });
    await opened.shows('Follow-ups: 3 of 10');
  });

  it('says who is blocked and why, and opens the session that raised it', async () => {
    const positions = [{ id: 'rep', title: 'Sales rep', workspaceId: 'sales', holder: { name: 'Mira', tenure: 1 } }];
    const block = { alertId: 'a', positionId: 'rep', kind: 'blocked', since: Date.now(), action: 'No price list' };
    const full = { ...block, impact: 'No quotes go out.', decision: 'Share the list.', sessionId: 'rep-session' };
    const showing =
      (alert: object): Transport =>
      async (input) =>
        input.endsWith('/overview')
          ? Response.json({ alerts: [alert], reports: [], positions })
          : lists([], [], positions)(input);
    const openSession = vi.fn();
    const shown = (Screen: unknown, alert: object) =>
      device(Screen, { dashboardApi: { request: showing(alert) }, openPage: vi.fn(), openSession });

    const page = shown(screens.ObjectivesPage, full);
    await page.shows('No price list');
    for (const said of ['Mira', 'Impact', 'No quotes go out.', 'Needed to continue', 'Share the list.'])
      expect(page.text()).toContain(said);
    await page.press('Open session');
    expect(openSession).toHaveBeenCalledWith('rep-session');

    // The tile stays short.
    const tile = shown(screens.ObjectivesTile, full);
    await tile.shows('No quotes go out.');
    expect(tile.text()).not.toContain('Share the list.');
    expect(tile.button('Open session')).toBeDefined();

    // Nothing is made up for a block that says less.
    const bare = shown(screens.ObjectivesPage, block);
    await bare.shows('No price list');
    expect(bare.text()).not.toContain('Impact');
    expect(bare.button('Open session')).toBeUndefined();
  });

  it('still lists decisions from an older computer, and never takes unreadable alerts for none', async () => {
    const answer =
      (status: number): Transport =>
      async (input) =>
        input.endsWith('/overview') ? new Response(null, { status }) : lists([], [])(input);
    const older = device(screens.ObjectivesPage, { dashboardApi: { request: answer(404) }, openPage: vi.fn() });
    await older.shows('No pages yet');
    const broken = device(screens.ObjectivesPage, { dashboardApi: { request: answer(503) }, openPage: vi.fn() });
    await broken.shows("Couldn't load objectives");
  });

  it('says objectives are not available on a host without them, such as Po Cloud', async () => {
    const request: Transport = async () => Response.json({ error: 'not mounted' }, { status: 404 });
    const screen = device(screens.ObjectivesTile, { dashboardApi: { request }, openPage: vi.fn() });
    await screen.shows('Objectives are not available here');
    expect(screen.button('Try again')).toBeUndefined();
  });

  it('says the computer is offline when it cannot be reached at all', async () => {
    const screen = device(screens.ObjectivesTile, { openPage: vi.fn() });
    await screen.shows('This computer is offline');
  });

  it('lists 100 assistants by name with what needs the owner first, and opens the right one', async () => {
    const ids = Array.from({ length: 100 }, (_, index) => 'p' + index);
    const positions = ids.map((id, index) => ({
      id,
      title: 'Seat ' + index,
      workspaceId: index < 40 ? 'sales' : 'finance',
      holder: { name: 'Assistant ' + index, tenure: 1 },
    }));
    const views = ids.map((id, index) => ({
      positionId: id,
      tenure: 1,
      viewId: 'today',
      title: 'Page ' + index,
      createdAt: 1,
    }));
    const { decision } = await computer();
    const asked = { ...decision, author: { positionId: 'p7', tenure: 1 } };
    const request = lists([asked], views, positions);
    const openPage = vi.fn();
    const all = device(screens.ObjectivesTile, { dashboardApi: { request }, openPage });
    await all.shows('Page 99');
    const rows = all.rows();
    expect(rows).toHaveLength(101);
    expect(rows[0]).toContain('Needs you');
    expect(rows[0]).toContain('Assistant 7');
    expect(rows[100]).toContain('Assistant 99, Seat 99');
    await all.press('Page 42');
    expect(openPage).toHaveBeenCalledExactlyOnceWith('objectives', 'view:p42:today');
    const sales = device(screens.ObjectivesTile, { dashboardApi: { request, workspaceId: 'sales' }, openPage });
    await sales.shows('Page 39');
    expect(sales.rows()).toHaveLength(41);
  });

  it('asks the computer after a lost reply, so an answer that was saved is never offered again', async () => {
    const { book, decision, request } = await computer();
    const lossy: Transport = async (input, init) => {
      const reply = await request(input, init);
      if (init?.method === 'POST') return Response.json({ error: 'gateway' }, { status: 502 });
      return reply;
    };
    const pageItemId = decisionItem(decision.decisionId);
    const screen = device(screens.ObjectivesPage, { dashboardApi: { request: lossy }, pageItemId });
    await screen.shows('If you approve');
    await screen.press('Approve');
    await screen.shows('Approved. The target is now 14 calls a day.');
    expect(screen.button('Decline')).toBeUndefined();
    expect(await book.read(key)).toMatchObject({ target: 14, revision: 2 });
  });
});

it('applies the first of two answers and tells the other device what was decided', async () => {
  const { book, decision, request } = await computer();
  const props = { dashboardApi: { request }, pageItemId: decisionItem(decision.decisionId) };
  const desk = device(web.ObjectivesPage, props);
  const pocket = device(phone.ObjectivesPage, props);
  await desk.shows('If you approve');
  await pocket.shows('If you approve');
  await desk.press('Approve');
  await desk.shows('Approved. The target is now 14 calls a day.');
  // The phone still shows the open decision. Its answer comes too late and must not undo the first one.
  await pocket.press('Decline');
  await pocket.shows('Approved. The target is now 14 calls a day.');
  expect(pocket.button('Decline')).toBeUndefined();
  expect(await book.read(key)).toMatchObject({ target: 14, revision: 2 });
  expect(await book.decisions.waitingFor()).toEqual([]);
});
