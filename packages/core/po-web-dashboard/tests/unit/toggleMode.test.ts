import { pluginApiUrl, sessionApiAddress } from '@agimon-ai/po-core/web';
import { afterEach, expect, it, vi } from 'vitest';

import type { ModeRecordProjection } from '../../src/types/hub';
import { sendFrame } from '../../src/web/lib/transport';
import { dropSessionStore, sessionStoreFor, toggleMode } from '../../src/web/stores/sessionStore';

vi.mock('../../src/web/lib/transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/transport')>()),
  sendFrame: vi.fn(),
}));

const id = 'toggle-session';
function mode(
  modeId: string,
  activation: ModeRecordProjection['activation'],
  actions: { id: string; enabled?: boolean; needsInput?: boolean; transition?: 'activate' | 'deactivate' }[],
): ModeRecordProjection {
  return {
    id: modeId,
    label: modeId,
    description: '',
    order: 1,
    activation,
    condition: 'ready',
    actions: actions.map((action) => ({
      label: action.id,
      description: '',
      enabled: true,
      needsInput: false,
      ...action,
    })),
  };
}
function seed(...modes: ModeRecordProjection[]) {
  sessionStoreFor(id).setState((state) => ({ ...state, modes: { version: 1, revision: 1, modes } }));
}
function answering(modes: ModeRecordProjection[]) {
  return vi.fn(async (_input: string, _init?: RequestInit) => Response.json({ version: 1, revision: 2, modes }));
}

afterEach(() => {
  vi.mocked(sendFrame).mockClear();
  dropSessionStore(id);
});

it('flips an input-free mode through the modes API with the given transport', async () => {
  seed(mode('help', 'inactive', [{ id: 'activate' }]));
  const request = answering([mode('help', 'active', [{ id: 'deactivate' }])]);
  await toggleMode('help', id, request);
  expect(request).toHaveBeenCalledWith(pluginApiUrl(sessionApiAddress(id), 'modes', '/action'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'help', action: 'activate' }),
  });
  expect(sessionStoreFor(id).state.modes?.modes[0]?.activation).toBe('active');
  expect(sendFrame).not.toHaveBeenCalled();
});

it('stops activating Voice through the supplied transport instead of reopening the mode command', async () => {
  seed(mode('voice-auto', 'activating', [{ id: 'deactivate' }]));
  const request = answering([mode('voice-auto', 'inactive', [{ id: 'activate' }])]);
  await toggleMode('voice-auto', id, request);
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    body: JSON.stringify({ mode: 'voice-auto', action: 'deactivate' }),
  });
  expect(sendFrame).not.toHaveBeenCalled();
});

it('ends an active goal through the API, its only input-free off action', async () => {
  seed(
    mode('goal', 'active', [
      { id: 'start', enabled: false, needsInput: true },
      { id: 'end', transition: 'deactivate' },
    ]),
  );
  const request = answering([mode('goal', 'inactive', [{ id: 'start', needsInput: true }])]);
  await toggleMode('goal', id, request);
  expect(request.mock.calls[0]?.[1]).toMatchObject({ body: JSON.stringify({ mode: 'goal', action: 'end' }) });
});

it('falls back to /mode when the action needs input or the catalog has not reported', async () => {
  seed(mode('plan', 'inactive', [{ id: 'activate', needsInput: true }]));
  const request = answering([]);
  await toggleMode('plan', id, request);
  await toggleMode('voice-auto', id, request);
  expect(request).not.toHaveBeenCalled();
  expect(vi.mocked(sendFrame).mock.calls.map(([, frame]) => JSON.stringify(frame))).toEqual([
    expect.stringContaining('/mode plan'),
    expect.stringContaining('/mode voice-auto'),
  ]);
});

it('shows a refused action as a session error', async () => {
  seed(mode('help', 'inactive', [{ id: 'activate' }]));
  await toggleMode('help', id, async () =>
    Response.json({ error: 'Mode already has an active action.' }, { status: 409 }),
  );
  expect(JSON.stringify(sessionStoreFor(id).state.entries)).toContain('Mode already has an active action.');
});
