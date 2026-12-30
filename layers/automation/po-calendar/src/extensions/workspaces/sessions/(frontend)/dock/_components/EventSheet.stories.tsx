import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { useState } from 'react';

import { CALENDAR_DESIGN as fixture } from '../../../../../../constants/calendarDesign';
import { EventSheetTarget } from './EventSheetView';

export const meta = {
  title: 'Calendar/EventSheet',
  component: EventSheetTarget,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;
export const Playground = { render: () => <EventSheetTarget fixture={fixture} /> };
export const Workspace = { render: () => <EventSheetTarget fixture={fixture} initialLevel="Workspace" /> };
/** Phase 4 target: the Custom schedule reads as words under the expression, presets one tap away. */
const globalCron = () => <EventSheetTarget fixture={fixture} initialLevel="Global" initialSchedule="Cron" />;
export const GlobalCron = { render: globalCron };
// The renderer has no dark switch for this package, so the dark target carries the theme itself.
export const GlobalCronDark = {
  render: () => (
    <>
      <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>
      {globalCron()}
    </>
  ),
};
export const Interval = { render: () => <EventSheetTarget fixture={fixture} initialSchedule="Interval" /> };
export const ExistingSession = {
  render: () => <EventSheetTarget fixture={fixture} initialTarget="Existing session" />,
};
function DelayTarget({ kind = 'Interval', initial = '45', edit = false }) {
  const [seconds, setSeconds] = useState(initial);
  const error = Number(seconds) >= 300 && kind === 'Interval' ? 'Enter a delay shorter than 300 seconds.' : undefined;
  return (
    <EventSheetTarget
      fixture={fixture}
      initialSchedule={kind}
      edit={edit}
      delay={{ seconds, onChange: setSeconds, error }}
    />
  );
}

export const RandomDelay = { render: () => <DelayTarget /> };
export const RandomDelayDisabled = { render: () => <DelayTarget kind="Once" initial="0" /> };
export const RandomDelayEdit = { render: () => <DelayTarget kind="Cron" initial="120" edit /> };
export const RandomDelayError = { render: () => <DelayTarget initial="300" /> };
export const ValidationError = { render: () => <EventSheetTarget fixture={fixture} invalid /> };
export const EditEvent = { render: () => <EventSheetTarget fixture={fixture} edit /> };

export const WorkflowEdit = {
  render: () => (
    <EventSheetTarget
      fixture={fixture}
      edit
      editor={{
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
      }}
    />
  ),
};

/** A live New event editor, so the Prompt or Workflow choice and the presets respond. */
function NewEventEditor({ workflow = false }: { workflow?: boolean }) {
  const [fields, setFields] = useState({
    title: workflow ? 'Weekly release notes' : '',
    prompt: '',
    executionKind: workflow ? ('Workflow' as const) : ('Prompt' as const),
    workflowKey: workflow ? 'release-notes.workflow.yml' : '',
    kind: workflow ? 'Cron' : 'Once',
    date: '2026-11-25',
    time: '09:00',
    seconds: '300',
    expr: '0 9 * * 1',
    tz: 'Australia/Sydney',
    targetKind: 'New session',
    targetId: 'workspace',
  });
  return (
    <EventSheetTarget
      fixture={fixture}
      editor={{
        fields,
        owner: 'Session',
        busy: false,
        choices: [{ id: 'workspace', name: 'po-studio' }],
        set: (field, value) => setFields((current) => ({ ...current, [field]: value })),
        save: () => {},
        close: () => {},
      }}
    />
  );
}
export const NewEvent = { render: () => <NewEventEditor /> };
export const NewWorkflowEvent = { render: () => <NewEventEditor workflow /> };
