import { CalendarCancelDialog } from '../../../../../(frontend)/fill/_components/CalendarEventDetail.native';
import { CALENDAR_DESIGN as fixture } from '../../../../../../constants/calendarDesign';
import { CalendarStoryFrame } from '../../_lib/calendarStoryFrame.native';
import { CalendarTarget } from './CalendarPanelView.native';

const meta = {
  title: 'Native/Calendar/CalendarPanel',
  component: CalendarTarget,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarTarget fixture={fixture} />
    </CalendarStoryFrame>
  ),
};
export const Light = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarTarget fixture={fixture} />
    </CalendarStoryFrame>
  ),
};
export const Session = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarTarget fixture={fixture} initialScope="Session" />
    </CalendarStoryFrame>
  ),
};
export const Everything = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarTarget fixture={fixture} initialScope="Everything" />
    </CalendarStoryFrame>
  ),
};
export const Empty = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarTarget fixture={fixture} state="empty" />
    </CalendarStoryFrame>
  ),
};
export const Loading = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarTarget fixture={fixture} state="loading" />
    </CalendarStoryFrame>
  ),
};
export const Error = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarTarget fixture={fixture} state="error" />
    </CalendarStoryFrame>
  ),
};
export const PermissionDenied = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarTarget fixture={fixture} state="denied" />
    </CalendarStoryFrame>
  ),
};
/** Phase 1 target: a denied level says why, and offers the calendar the person can still see. */
const deniedTarget = (scheme: 'light' | 'dark') => (
  <CalendarStoryFrame scheme={scheme}>
    <CalendarTarget fixture={fixture} state="denied" />
  </CalendarStoryFrame>
);
export const PermissionDeniedTarget = { render: () => deniedTarget('dark') };
export const PermissionDeniedTargetLight = { render: () => deniedTarget('light') };
/** Phase 2 target (A1): Cancel asks first and offers Pause, which keeps the event resumable. */
const cancelConfirmTarget = (scheme: 'light' | 'dark') => {
  const noop = () => undefined;
  return (
    <CalendarStoryFrame scheme={scheme}>
      <CalendarTarget fixture={fixture} />
      <CalendarCancelDialog title="Morning review" paused={false} onConfirm={noop} onPause={noop} onDismiss={noop} />
    </CalendarStoryFrame>
  );
};
export const CancelConfirmTarget = { render: () => cancelConfirmTarget('dark') };
export const CancelConfirmTargetLight = { render: () => cancelConfirmTarget('light') };
