// @vitest-environment jsdom
import { createHash } from 'node:crypto';

import type { SessionSwitchRef } from '@agimon-ai/po-core/sessionProtocol';
import { PO_CLOUD_HOST_ID } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ConsultPanel, profileAccess } from '../../src/web/features/selection/ProfileActions';
import { SettingChoices } from '../../src/web/features/selection/selectionChoices';
import { bindCollaboration, currentRoom } from '../../src/web/stores/collaborationStore';
import { setActiveSession } from '../../src/web/stores/sessionsStore';
import * as settings from '../../src/web/stores/sessionStore';

const owner = { node: true, canOwnSession: true, canInteract: true, state: 'on' as const };
it('requires live Node ownership for handoff and a separate consult capability', () => {
  expect(profileAccess('s', owner)).toMatchObject({ handoff: true, consult: false });
  for (const room of [
    undefined,
    { ...owner, node: false },
    { ...owner, state: 'off' as const },
    { ...owner, canOwnSession: false },
  ])
    expect(profileAccess('s', room).handoff).toBe(false);
  expect(
    profileAccess(PO_CLOUD_HOST_ID + '/s', {
      ...owner,
      consult: { consultProfileOnce: vi.fn(), cancelConsult: vi.fn(), lookupConsultReceipt: vi.fn() },
    }),
  ).toEqual({ cloud: true, handoff: false, consult: false });
});
it('previews an isolated pinned question and recovers a lost receipt after reopening without replay', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const consult = {
    consultProfileOnce: vi.fn().mockRejectedValue(new Error('lost')),
    lookupConsultReceipt: vi.fn().mockResolvedValue({ operationId: 'op', status: 'running' }),
    cancelConsult: vi.fn().mockResolvedValue({ operationId: 'op', status: 'cancelled' }),
  };
  const { stop, delivery } = bindRoom(consult);
  const el = document.createElement('div');
  const root = createRoot(el);
  const click = async (label: string) =>
    act(async () =>
      Array.from(el.querySelectorAll('button'))
        .find((x) => x.textContent === label)!
        .click(),
    );
  try {
    await vi.waitFor(() => expect(currentRoom('s')).toBeDefined());
    const mount = (key: string) =>
      act(async () => root.render(createElement(ConsultPanel, { key, room: currentRoom('s')! })));
    await mount('start');
    await act(async () => {
      el.querySelectorAll('input,textarea').forEach((field, index) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(
          field,
          ['Reviewer', 'v3', 'My question'][index],
        );
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });
    await click('Preview consult');
    expect(el.textContent).toContain('[Consult: Reviewer · v3]');
    expect(consult.consultProfileOnce).not.toHaveBeenCalled();
    await click('Ask Reviewer once');
    const { clientRequestId, expiresAt, payloadDigest, assistantTurnIds } =
      consult.consultProfileOnce.mock.calls[0]![0];
    expect(assistantTurnIds).toEqual([]);
    expect(payloadDigest).toBe(
      createHash('sha256')
        .update(JSON.stringify(['s', clientRequestId, expiresAt, 5, 2, 'consult', 'Reviewer', 'v3', 'My question', []]))
        .digest('hex'),
    );
    await mount('reopen');
    expect(el.textContent).not.toContain('My question');
    await click('Check receipt');
    expect(consult.lookupConsultReceipt).toHaveBeenCalledWith({ clientRequestId, expiresAt });
    await click('Cancel consult');
    expect(consult.cancelConsult).toHaveBeenCalledWith({ operationId: 'op' });
    expect(el.textContent).toContain('Cancelled');
    expect(consult.consultProfileOnce).toHaveBeenCalledOnce();
    expect(delivery.submitArbitrated).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    stop();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  }
});

function bindRoom(consult?: Parameters<typeof bindCollaboration>[0]['consult']) {
  const delivery = {
    lookupReceipt: vi.fn(),
    postHumanMessage: vi.fn(),
    shareHumanMessageWithAssistant: vi.fn(),
    submitArbitrated: vi.fn(),
  };
  const stop = bindCollaboration({
    sessionId: 's',
    localId: 's',
    node: true,
    consult,
    delivery,
    journal: { readPeopleJournalPage: async () => ({ events: [] }) },
    data: {
      readRoom: async () => ({ ...owner, actorId: 'me', audienceRevision: 5, participationRevision: 2 }),
      stageHumanAttachment: vi.fn(),
      cancelHumanAttachment: vi.fn(),
      readHumanAttachment: vi.fn(),
    },
  });
  return { stop, delivery };
}

it('closes without a change and sends only one profile pick on selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { stop } = bindRoom();
  setActiveSession('s');
  const el = document.createElement('div');
  const root = createRoot(el);
  const release = settings.bindSettingClient('s', async () => ({ release: vi.fn() }) as unknown as SessionSwitchRef);
  vi.spyOn(settings, 'loadSettingOptions').mockResolvedValue(undefined);
  const pick = vi.spyOn(settings, 'pickSetting').mockImplementation(() => {});
  try {
    await vi.waitFor(() => expect(currentRoom('s')).toBeDefined());
    settings.sessionStoreFor('s').setState((state) => ({
      ...state,
      settingClient: {
        ...state.settingClient!,
        options: { profile: { loading: false, items: [{ id: 'review', label: 'Reviewer' }] } },
      },
    }));
    await act(async () => root.render(createElement(SettingChoices, { axis: 'profile' })));
    await act(async () => root.render(null));
    expect(pick).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(SettingChoices, { axis: 'profile' })));
    await act(async () =>
      Array.from(el.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('Reviewer'))!
        .click(),
    );
    expect(el.textContent).not.toContain('Compact and switch');
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick).toHaveBeenCalledWith('s', 'profile', ['review']);
  } finally {
    await act(async () => root.unmount());
    release();
    stop();
    settings.resetSessionStores();
    setActiveSession(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
