import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';

import type { useCalendar } from '../../_lib/useCalendar';
import { EventSheetTarget } from './EventSheetView';

/**
 * Cancel is final, so it asks first and offers Pause, which keeps the event resumable.
 * `paused` hides Pause instead: the event is already stopped.
 */
export function CalendarCancelDialog({
  title,
  paused,
  busy,
  onConfirm,
  onPause,
  onDismiss,
}: {
  title: string;
  paused: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onPause: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <DialogContent width="sm">
        <DialogHeader>
          <DialogTitle className="text-base">
            {t('calendar.ui.cancelEventTitle', 'Cancel "{title}"?', { title })}
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {paused
              ? t(
                  'calendar.ui.cancelPausedEventDescription',
                  'It will never run again and this cannot be undone. Past runs stay in its history.',
                )
              : t(
                  'calendar.ui.cancelEventDescription',
                  'It will never run again and this cannot be undone. Past runs stay in its history. Pause it instead to stop runs and keep the option to resume.',
                )}
          </DialogDescription>
          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
              {t('calendar.ui.keepEvent', 'Keep event')}
            </Button>
            {paused ? null : (
              <Button variant="outline" size="sm" disabled={busy} onClick={onPause}>
                {t('calendar.ui.pauseInstead', 'Pause instead')}
              </Button>
            )}
            <Button variant="danger" size="sm" disabled={busy} onClick={onConfirm}>
              {t('calendar.ui.cancelEvent', 'Cancel event')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The editor and cancel confirmation of a live calendar, shared by the dock and the Calendar page.
 * The views show the action error once, and run history lives in the open event's details.
 */
export function CalendarDialogs({ model }: { model: ReturnType<typeof useCalendar> }) {
  const t = useT();
  return (
    <>
      {model.cancelling ? (
        <CalendarCancelDialog
          title={model.cancelling.title}
          paused={model.cancelling.status === 'paused'}
          busy={model.busy}
          onConfirm={() => model.actions.event('confirmCancel', model.cancelling!.id)}
          onPause={() => {
            model.actions.event('pause', model.cancelling!.id);
            model.dismissCancel();
          }}
          onDismiss={model.dismissCancel}
        />
      ) : null}
      {model.editor ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !model.busy) model.editor?.close();
          }}
        >
          <DialogContent className="flex max-h-[88vh] flex-col overflow-hidden p-0" aria-describedby={undefined}>
            <DialogTitle className="sr-only">
              {model.editing === 'new'
                ? t('calendar.ui.newEvent', 'New event')
                : t('calendar.ui.editEvent', 'Edit event')}
            </DialogTitle>
            <EventSheetTarget fixture={model.data} editor={model.editor} edit={model.editing !== 'new'} />
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
