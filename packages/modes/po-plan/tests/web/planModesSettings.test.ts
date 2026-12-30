import { PO_PLANNING_MODE_LIMITS } from '@agimon-ai/po-config';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it, vi } from 'vitest';

import { PLAN_MODE_LIMITS } from '../../src/constants/planModes';
import {
  draftOf,
  EMPTY_PLAN_MODE_DRAFT,
  layerHash,
  planModeDraftErrors,
} from '../../src/extensions/(frontend)/_lib/planModeDraft';
import { readPlanModes, removePlanMode, savePlanMode } from '../../src/extensions/(frontend)/_lib/planModesApi';
import {
  draftErrorsAfterChange,
  INITIAL_PLAN_MODES_PAGE,
  planModesListState,
  planModesPage,
  planModesSubmission,
  type PlanModesPageState,
} from '../../src/extensions/(frontend)/_lib/planModesPage';
import planModesPanel from '../../src/extensions/(frontend)/setting/plan-modes.panel.web';

const t = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const draft = { id: 'arch', label: 'Architecture', description: '', brief: 'Compare designs.' };

describe('plan mode draft checks', () => {
  it('match po-config, which the server enforces', () => {
    expect(PLAN_MODE_LIMITS).toEqual(PO_PLANNING_MODE_LIMITS);
  });

  it('accept a good draft and refuse what the server would, beside the field', () => {
    expect(planModeDraftErrors(draft, t)).toEqual({});
    expect(planModeDraftErrors({ ...draft, id: 'normal' }, t).id).toMatch(/normal is built in/);
    expect(planModeDraftErrors({ ...draft, id: 'debug' }, t)).toEqual({});
    expect(planModeDraftErrors({ ...draft, id: 'Bad_Id' }, t).id).toMatch(/lowercase/);
    expect(planModeDraftErrors({ ...draft, label: 'x'.repeat(49) }, t).label).toMatch(/48/);
    expect(planModeDraftErrors({ ...draft, description: 'x'.repeat(241) }, t).description).toMatch(/240/);
    // 3000 characters, 9000 bytes.
    expect(planModeDraftErrors({ ...draft, brief: '\u754c'.repeat(3000) }, t).brief).toMatch(/8 KB/);
  });

  it('do not judge a fixed id when editing, and round-trip an entry', () => {
    expect(planModeDraftErrors({ ...draft, id: 'normal' }, t, true)).toEqual({});
    expect(draftOf({ ...draft, description: undefined, scope: 'host', overridesHost: false })).toEqual(draft);
    expect(EMPTY_PLAN_MODE_DRAFT).toEqual({ id: '', label: '', description: '', brief: '' });
  });

  it('present the hash of the file this page edits, empty before the workspace has one', () => {
    const host = { file: '/h/config.yaml', hash: 'h1', modes: {} };
    const view = { modes: [], host, hidden: [] };
    expect(layerHash(view, 'host')).toBe('h1');
    expect(layerHash(view, 'workspace')).toBe('');
    expect(layerHash({ ...view, workspace: { ...host, file: '/w/.po/config.yaml', hash: 'w1' } }, 'workspace')).toBe(
      'w1',
    );
  });
});

describe('plan modes panel API', () => {
  const answer = (status: number, body: unknown) =>
    vi.fn(async (_url: string, _init?: RequestInit) => Response.json(body, { status }));
  const bodyOf = (init: RequestInit | undefined): unknown => JSON.parse(init?.body as string);

  it('reads and writes the mount the place names, writes through the step-up request', async () => {
    const read = answer(200, { modes: [] });
    const write = answer(200, { view: { modes: [] }, active: true });

    await readPlanModes(read, { scope: 'host' });
    await savePlanMode(write, { scope: 'workspace', workspaceId: 'w1' }, { ...draft, label: ' Arch ' }, 'h1');
    await removePlanMode(write, { scope: 'host' }, 'arch', 'h2');

    expect(read.mock.calls[0]![0]).toMatch(/\/api\/plugins\/plan-modes\/modes$/);
    const [saveUrl, saveInit] = write.mock.calls[0]!;
    expect(saveUrl).toMatch(/\/api\/workspaces\/w1\/plugins\/plan-modes\/modes$/);
    expect(saveInit?.method).toBe('PUT');
    expect(bodyOf(saveInit)).toEqual({
      id: 'arch',
      label: 'Arch',
      brief: 'Compare designs.',
      expectedHash: 'h1',
    });
    const [removeUrl, removeInit] = write.mock.calls[1]!;
    expect(removeUrl).toMatch(/\/api\/plugins\/plan-modes\/modes$/);
    expect([removeInit?.method, bodyOf(removeInit)]).toEqual(['DELETE', { id: 'arch', expectedHash: 'h2' }]);
  });

  it('classifies failures by status: conflict with the fresh list, invalid with the fix, the rest as failed', async () => {
    const view = { modes: [], host: { file: 'f', hash: 'new', modes: {} }, hidden: [] };
    const place = { scope: 'host' } as const;

    expect(await savePlanMode(answer(409, { error: 'x', hash: 'new', view }), place, draft, 'old')).toEqual({
      ok: false,
      kind: 'conflict',
      view,
    });
    expect(await savePlanMode(answer(400, { error: 'Pick another id.' }), place, draft, 'h')).toEqual({
      ok: false,
      kind: 'invalid',
      error: 'Pick another id.',
    });
    expect(await savePlanMode(answer(500, { error: 'stack trace' }), place, draft, 'h')).toEqual({
      ok: false,
      kind: 'failed',
    });
    const offline = vi.fn(async (): Promise<Response> => {
      throw new TypeError('Failed to fetch');
    });
    expect(await removePlanMode(offline, place, 'arch', 'h')).toEqual({ ok: false, kind: 'failed' });
  });
});

describe('plan modes page state', () => {
  const entry = { ...draft, scope: 'host' as const, overridesHost: false };
  const view = { modes: [entry], host: { file: '/h/config.yaml', hash: 'h1', modes: {} }, hidden: [] };
  const fresh = { ...view, host: { ...view.host, hash: 'h2' } };
  const loaded = planModesPage(INITIAL_PLAN_MODES_PAGE, { type: 'read', result: { ok: true, value: view } });
  const editing = planModesPage(loaded, { type: 'open', dialog: { kind: 'edit', mode: entry } });
  const sending = planModesPage(editing, { type: 'sending' });

  it('tells a first failed read from a stale list', () => {
    const failed = planModesPage(INITIAL_PLAN_MODES_PAGE, { type: 'read', result: { ok: false, kind: 'failed' } });
    expect(planModesListState(failed)).toEqual({ loadFailed: true, stale: false });
    expect(planModesListState(loaded)).toEqual({ loadFailed: false, stale: false });
    const reread = planModesPage(loaded, { type: 'read', result: { ok: false, kind: 'failed' } });
    expect(planModesListState(reread)).toEqual({ loadFailed: false, stale: true });
    expect(reread.view).toBe(view);
    expect(planModesListState({ ...loaded, view: { ...view, error: 'unreadable' } }).stale).toBe(true);
  });

  it('opens each dialog with its draft and sends the edited file hash', () => {
    expect(editing.draft).toEqual(draft);
    const adding = planModesPage(editing, { type: 'open', dialog: { kind: 'add' } });
    expect(adding.draft).toEqual(EMPTY_PLAN_MODE_DRAFT);
    expect(planModesSubmission(editing, 'host', t)).toEqual({ kind: 'save', draft, hash: 'h1' });
    const removing = planModesPage(editing, { type: 'open', dialog: { kind: 'remove', mode: entry } });
    expect(planModesSubmission(removing, 'host', t)).toEqual({ kind: 'remove', id: 'arch', hash: 'h1' });
    expect(planModesSubmission(loaded, 'host', t)).toBeUndefined();
    expect(planModesSubmission(sending, 'host', t)).toBeUndefined();
  });

  it('refuses a bad draft before sending, then rechecks as the person types', () => {
    const adding = planModesPage(loaded, { type: 'open', dialog: { kind: 'add' } });
    expect(draftErrorsAfterChange(adding, { ...draft, id: 'normal' }, t)).toBeUndefined();
    const bad = planModesPage(adding, { type: 'draft', draft: { ...draft, id: 'normal' } });
    const submission = planModesSubmission(bad, 'host', t);
    expect(submission?.kind).toBe('refused');
    const refused = planModesPage(bad, { type: 'refused', errors: { id: 'built in' } });
    expect(draftErrorsAfterChange(refused, draft, t)).toEqual({});
    expect(planModesPage(refused, { type: 'draft', draft, errors: {} }).errors).toEqual({});
  });

  it('closes only on success and keeps the draft through every failure', () => {
    const saved = planModesPage(sending, {
      type: 'written',
      result: { ok: true, value: { view: fresh, active: true } },
    });
    expect(saved).toMatchObject({ dialog: undefined, busy: false, view: fresh });
    const conflict = planModesPage(sending, { type: 'written', result: { ok: false, kind: 'conflict', view: fresh } });
    expect(conflict).toMatchObject({ conflict: true, draft, view: fresh, dialog: editing.dialog });
    // The next save presents the reread hash, so a deliberate second save goes through.
    expect(planModesSubmission(conflict, 'host', t)).toMatchObject({ hash: 'h2' });
    expect(planModesPage(conflict, { type: 'reloading' }).conflict).toBe(false);
    const bare = planModesPage(sending, { type: 'written', result: { ok: false, kind: 'conflict' } });
    expect(bare.view).toBe(view);
    const invalid = planModesPage(sending, { type: 'written', result: { ok: false, kind: 'invalid', error: 'Full.' } });
    expect(invalid.errors).toEqual({ id: 'Full.' });
    const failed = planModesPage(sending, { type: 'written', result: { ok: false, kind: 'failed' } });
    expect(failed).toMatchObject({ failed: true, busy: false, draft });
    const removing: PlanModesPageState = { ...sending, dialog: { kind: 'remove', mode: entry } };
    expect(
      planModesPage(removing, { type: 'written', result: { ok: false, kind: 'invalid', error: 'x' } }).failed,
    ).toBe(true);
  });

  it('does not close while a write is in flight', () => {
    expect(planModesPage(sending, { type: 'close' })).toBe(sending);
    expect(planModesPage(editing, { type: 'close' }).dialog).toBeUndefined();
  });
});

it('registers Plan modes as local-only without changing its Desktop copy', () => {
  expect(planModesPanel.localOnly).toBe(true);
  expect(planModesPanel.detail).toContain('on this computer');
});
