import { PoWorkflowRunRefSchema } from '@agimon-ai/po-core/workflow';
import { Check } from 'typebox/value';

import { canonicalCalendarJson } from '../../schemas/calendar';
import type { CalendarExecutors, CalendarSessionExecutor, CalendarSessionExecutorOptions } from './type';

export function createCalendarExecutors(): CalendarExecutors {
  const executors = new Map<string, CalendarSessionExecutor>();
  return {
    register(sessionId, executor) {
      executors.set(sessionId, executor);
      return () => {
        if (executors.get(sessionId) === executor) executors.delete(sessionId);
      };
    },
    get: (sessionId) => executors.get(sessionId),
  };
}

/** Executes one fire for its own session. The fire must be running here at the event's current revision. */
export function createCalendarSessionExecutor({
  sessionId,
  store,
  launchers,
  workflows,
  modes,
  selection,
}: CalendarSessionExecutorOptions): CalendarSessionExecutor {
  return {
    async run({ event: requested, occurrence: claimed, signal }) {
      signal.throwIfAborted();
      const occurrence = await store.getOccurrence(claimed.id);
      // A started central occurrence owns its immutable driver, not the event's latest revision.
      const event = occurrence?.centralJob
        ? { ...occurrence.centralJob.snapshot.event, id: occurrence.eventId, revision: occurrence.revision }
        : await store.get(requested.id);
      signal.throwIfAborted();
      if (
        !event ||
        !occurrence ||
        occurrence.eventId !== requested.id ||
        (occurrence.centralJob && occurrence.revision !== claimed.revision) ||
        occurrence.eventId !== event.id ||
        occurrence.sessionId !== sessionId ||
        occurrence.state !== 'running' ||
        occurrence.revision !== event.revision
      )
        throw new Error('Calendar fire no longer matches this session.');
      const active = modes();
      const missing = (event.assignment?.modes ?? []).filter((mode) => !active.includes(mode));
      if (missing.length) throw new Error(`Modes are not active in the new session: ${missing.join(', ')}.`);
      if (event.workflow) {
        if (event.owner.level === 'session' && event.owner.sessionId === sessionId) {
          const applied = selection?.();
          for (const axis of ['profile', 'domains', 'preset'] as const) {
            const expected = event.assignment?.[axis];
            if (expected !== undefined && canonicalCalendarJson(expected) !== canonicalCalendarJson(applied?.[axis]))
              throw new Error(`The Calendar event owner's active ${axis} does not match the event assignment.`);
          }
        }
        const service = workflows();
        if (!service) throw new Error('Workflows are unavailable in this session. Add the workflow layer.');
        const { key, inputs, prompt } = event.workflow;
        const run = await service.launch(
          { source: 'repo', key },
          { ...(inputs ? { inputs } : {}), ...(prompt ? { prompt } : {}) },
        );
        signal.throwIfAborted();
        if (!Check(PoWorkflowRunRefSchema, run)) throw new Error('Workflow launch returned an invalid receipt.');
        const { runId, ownerSessionId, runKey, registryWorkspace } = run;
        return { workflowRun: { runId, ownerSessionId, runKey, registryWorkspace } };
      }
      if (event.action) {
        const result = await launchers.runOnce(event.action.launcherId, event.action.input, {
          eventId: event.id,
          occurrenceId: occurrence.id,
          sessionId,
          signal,
        });
        return result.summary ? { summary: result.summary } : {};
      }
      throw new Error('Prompt fires are delivered by the dispatcher.');
    },
  };
}
