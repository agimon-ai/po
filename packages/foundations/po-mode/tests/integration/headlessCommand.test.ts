import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import type { ModeCatalogService, ModeRecord } from '../../src/schemas/mode';
import { headlessModeCommand } from '../../src/services/headlessCommand';

function harness(answers: unknown[]) {
  const record: ModeRecord = {
    descriptor: {
      source: '@agimon-ai/test',
      id: 'plan',
      label: 'Plan',
      description: 'Planning',
      order: 1,
      actions: [
        {
          id: 'start',
          label: 'Start',
          description: 'Start planning',
          contexts: ['headless'],
          parameters: [
            { name: 'confirm', label: 'Confirm', kind: 'boolean', required: true },
            { name: 'note', label: 'Note', kind: 'string', required: true },
            { name: 'count', label: 'Count', kind: 'number', required: true },
            {
              name: 'style',
              label: 'Style',
              kind: 'enum',
              required: true,
              choices: [{ label: 'Brief', value: 'brief' }],
            },
          ],
        },
      ],
    },
    state: { activation: 'inactive', condition: 'ready', actions: [] },
    ownerGeneration: 'owner',
    registrationId: 'registration',
    stateRevision: 1,
  };
  const invoke = vi.fn(async () => ({ operationId: 'operation', catalogRevision: 1, mode: record }));
  const catalog = { list: () => [record], invoke } as unknown as ModeCatalogService;
  const request = vi.fn(async () => answers.shift());
  const notify = vi.fn();
  const clientMetadata = { version: 1, deviceId: 'device', clientKind: 'web', deviceName: 'Laptop', nameUpdatedAt: 0 };
  const mediaRegistration = {
    verifiedPrincipal: 'principal',
    originHostId: 'host',
    logicalDeviceId: 'phone-1',
    instanceId: 'tab',
    registrationId: 'issued',
    registrationGeneration: 1,
    hubConnectionId: 'hub',
    mediaConnectionId: 'media',
  };
  const execution = {
    client: { request, notify },
    clientMetadata,
    mediaRegistration,
  } as unknown as PoHeadlessExecutionContext;
  return { command: headlessModeCommand(catalog), execution, request, notify, invoke, clientMetadata };
}

describe('headless mode command interaction', () => {
  it('converts typed client replies into catalog arguments, retaining false', async () => {
    const h = harness(['[ ] Plan: Planning', false, 'hello', '3', 'Brief']);
    await h.command.execute('', h.execution);
    expect(h.request.mock.calls).toHaveLength(5);
    expect(h.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: 'start',
        arguments: { confirm: false, note: 'hello', count: 3, style: 'brief' },
      }),
      expect.any(String),
      undefined,
      // The sending device reaches the mode, so it can act for that device.
      h.clientMetadata,
      h.execution.mediaRegistration,
    );
    expect(h.notify).toHaveBeenCalledWith({ body: 'Plan is inactive.', level: 'info' });
  });

  it.each([
    [null],
    ['unrecognized'],
    ['[ ] Plan: Planning', null],
    ['[ ] Plan: Planning', true, null],
    ['[ ] Plan: Planning', true, ''],
    ['[ ] Plan: Planning', true, 'note', 'NaN'],
    ['[ ] Plan: Planning', true, 'note', '2', null],
    ['[ ] Plan: Planning', true, 'note', '2', 'invalid'],
  ])('does not invoke a mode after cancellation or invalid replies: %j', async (...answers) => {
    const h = harness(answers);
    await h.command.execute('', h.execution);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('reports a rejected action to the requesting client', async () => {
    const h = harness([true, 'note', '2', 'Brief']);
    h.invoke.mockRejectedValueOnce(new Error('Owner stopped'));
    await h.command.execute('plan start', h.execution);
    expect(h.notify).toHaveBeenCalledWith({ body: 'Plan Start failed: Owner stopped', level: 'error' });
  });
});
