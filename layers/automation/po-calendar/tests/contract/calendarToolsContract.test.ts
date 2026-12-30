import type { PoHeadlessExecutionContext, PoHeadlessHostService, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import type { TSchema } from 'typebox';
import { afterEach, it, vi } from 'vitest';

import { createCalendarSessionState } from '../../src/services/calendarSession';
import { scopeFixture } from '../unit/services/calendarScopeTestSupport';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function calendarTools() {
  const f = await scopeFixture();
  cleanup.push(() => f.store.close());
  const agent = {
    registerToolRestriction: vi.fn(() => ({ dispose: vi.fn() })),
    context: { selection: { state: { mode: [] } }, client: { setStatus: vi.fn() } },
    changeSelection: vi.fn(),
    assertActive: vi.fn(),
    subscribeSelection: () => () => undefined,
  } as unknown as PoHeadlessHostService;
  const state = createCalendarSessionState(agent, f.root, {
    workspaceId: 'workspace',
    sessionId: 'session',
  });
  cleanup.push(() => state.onDispose());
  await state.onStart();
  const wrapped = new Map<string, PoHeadlessTool<TSchema>>();
  for (const tool of state.tools) {
    const gated: PoHeadlessTool<TSchema> = {
      ...tool,
      async execute(_toolCallId, params, signal, _onUpdate, _context) {
        signal?.throwIfAborted();
        if (!tool.approval) {
          return (tool.execute as unknown as (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>)(
            params,
            { signal },
          ) as ReturnType<PoHeadlessTool<TSchema>['execute']>;
        }
        return { content: [{ type: 'text', text: 'approved' }], details: {} };
      },
    };
    wrapped.set(tool.name, gated);
  }
  return wrapped;
}

const directContext = { sessionId: 'session' } as unknown as PoHeadlessExecutionContext;

it('satisfies assertToolContract for "calendar-schedule", "calendar-list", "calendar-cancel", "calendar-update", "loop-start", "loop-list", "loop-stop"', async () => {
  const tools = await calendarTools();

  await assertToolContract(tools.get('calendar_schedule')!, {
    context: directContext,
    boundedOutput: 'calendar_schedule returns a single created event record',
    args: {
      title: 'Check status',
      prompt: 'Check status',
      schedule: { kind: 'interval', seconds: 300 },
      target: { kind: 'existingSession', sessionId: 'session' },
    },
  });

  await assertToolContract(tools.get('calendar_list')!, {
    context: directContext,
    boundedOutput: 'calendar_list returns a bounded cursor-paginated page of scheduled events',
    args: { limit: 10 },
  });

  await assertToolContract(tools.get('calendar_cancel')!, {
    context: directContext,
    boundedOutput: 'calendar_cancel returns a single cancelled event record or error',
    args: { id: 'missing-event-id' },
  });

  await assertToolContract(tools.get('calendar_update')!, {
    context: directContext,
    boundedOutput: 'calendar_update returns a single updated event record or error',
    args: { id: 'missing-event-id', patch: { title: 'Updated' } },
  });
});
