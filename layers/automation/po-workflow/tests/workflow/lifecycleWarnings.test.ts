import { expect, it, vi } from 'vitest';

import { WorkflowLifecycleError } from '../../src/dataTypes/workflowErrors';
import { createLifecycleWarnings } from '../../src/services/serverRuntime/lifecycleWarnings';

function setup() {
  const telemetry = { recordWarning: vi.fn(), recordEvent: vi.fn() };
  return { ...telemetry, ...createLifecycleWarnings(telemetry, 'session') };
}
const failure = () => new WorkflowLifecycleError({ message: 'offline' });

it('counts a burst and reports recovery, then admits the next failure immediately', async () => {
  const { track, recordWarning, recordEvent } = setup();
  for (let i = 0; i < 1922; i++) await track('runs', Promise.reject(failure()));
  expect(recordWarning).toHaveBeenCalledTimes(1);
  await track('runs', Promise.resolve());
  expect(recordEvent).toHaveBeenCalledWith('po_workflow.session_lifecycle_recovered', {
    session_id: 'session',
    phase: 'runs',
    'workflow.repeat_count': 1921,
  });
  await track('runs', Promise.reject(failure()));
  expect(recordWarning).toHaveBeenCalledTimes(2);
});

it('keeps actionable failures separate and bounds retained targets', () => {
  const { report, recordWarning } = setup();
  report(failure(), 'runs');
  report(failure(), 'observe');
  report(new WorkflowLifecycleError({ message: 'different' }), 'observe');
  for (let i = 0; i < 2; i++) {
    report(new WorkflowLifecycleError({ message: 'offline', context: { run: i } }), 'runs');
    report(failure());
  }
  for (let i = 0; i < 65; i++) report(failure(), 'rehydrate', String(i));
  report(failure(), 'rehydrate', '0');
  expect(recordWarning).toHaveBeenCalledTimes(73);
});

it('does not extend the reporting window after each duplicate', () => {
  const { report, recordWarning } = setup();
  const clock = vi.spyOn(Date, 'now');
  try {
    for (const now of [0, 29999, 30000]) {
      clock.mockReturnValue(now);
      report(failure(), 'runs');
    }
    expect(recordWarning).toHaveBeenCalledTimes(2);
    expect(recordWarning.mock.calls[1]?.[2]).toMatchObject({ 'workflow.repeat_count': 1 });
  } finally {
    clock.mockRestore();
  }
});

it('does not signal recovery for stale work finishing after a failure', async () => {
  const { track, report, recordEvent } = setup();
  const stale = track('runs', Promise.resolve());
  report(failure(), 'runs');
  await stale;
  expect(recordEvent).not.toHaveBeenCalled();
});
