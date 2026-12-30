import { useState } from 'react';

import { CALENDAR_DESIGN as fixture } from '../../../../../../constants/calendarDesign';
import { CalendarStoryFrame } from '../../_lib/calendarStoryFrame.native';
import { EventSheetTarget } from './EventSheetView.native';

export const meta = {
  title: 'Native/Calendar/EventSheet',
  component: EventSheetTarget,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} />
    </CalendarStoryFrame>
  ),
};
export const Light = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <EventSheetTarget fixture={fixture} />
    </CalendarStoryFrame>
  ),
};
export const Workspace = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} initialLevel="Workspace" />
    </CalendarStoryFrame>
  ),
};
export const GlobalCron = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} initialLevel="Global" initialSchedule="Cron" />
    </CalendarStoryFrame>
  ),
};
export const Interval = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} initialSchedule="Interval" />
    </CalendarStoryFrame>
  ),
};
function DelayTarget({ kind = 'Interval', initial = '45', edit = false, light = false }) {
  const [seconds, setSeconds] = useState(initial);
  const error = Number(seconds) >= 300 && kind === 'Interval' ? 'Enter a delay shorter than 300 seconds.' : undefined;
  return (
    <CalendarStoryFrame scheme={light ? 'light' : 'dark'}>
      <EventSheetTarget
        fixture={fixture}
        initialSchedule={kind}
        edit={edit}
        delay={{ seconds, onChange: setSeconds, error }}
      />
    </CalendarStoryFrame>
  );
}

export const RandomDelay = { render: () => <DelayTarget /> };
export const RandomDelayLight = { render: () => <DelayTarget light /> };
export const RandomDelayDisabled = { render: () => <DelayTarget kind="Once" initial="0" /> };
export const RandomDelayEdit = { render: () => <DelayTarget kind="Cron" initial="120" edit /> };
export const RandomDelayError = { render: () => <DelayTarget initial="300" /> };
export const ExistingSession = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} initialTarget="Existing session" />
    </CalendarStoryFrame>
  ),
};
export const ValidationError = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} invalid />
    </CalendarStoryFrame>
  ),
};
export const EditEvent = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} edit />
    </CalendarStoryFrame>
  ),
};

const workflowEditor = {
  fields: {
    title: 'Daily review',
    prompt: '',
    kind: 'Interval',
    seconds: '300',
    date: '',
    time: '',
    expr: '',
    tz: 'UTC',
    targetKind: 'New session',
    targetId: 'workspace',
  },
  owner: 'Session',
  busy: false,
  choices: [{ id: 'workspace', name: 'Po workspace' }],
  execution: 'Workflow: daily-review',
  assignment: 'careful',
  set: () => {},
  save: () => {},
  close: () => {},
};
export const WorkflowEdit = {
  render: () => (
    <CalendarStoryFrame>
      <EventSheetTarget fixture={fixture} edit editor={workflowEditor} />
    </CalendarStoryFrame>
  ),
};
export const WorkflowEditLight = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <EventSheetTarget fixture={fixture} edit editor={workflowEditor} />
    </CalendarStoryFrame>
  ),
};
