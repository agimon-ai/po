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

/**
 * The confirmation between the "remove" menu item and `/goal clear`.
 *
 * Removing a goal is not just clearing a row: the session archives it to this
 * repository's goal history and aborts the turn in flight. Both are worth
 * saying, because one is recoverable and the other interrupts work the reader
 * may be watching.
 */
export function RemoveGoalDialog({
  objective,
  open,
  onConfirm,
  onCancel,
  pending,
  notice,
}: {
  objective: string;
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  pending?: boolean;
  notice?: string;
}) {
  const t = useT();
  return (
    <Dialog
      open={open}
      onOpenChange={(next: boolean) => {
        if (!next && !pending) onCancel();
      }}
    >
      <DialogContent width="md" data-testid="goal-remove-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('goal.ui.removeGoal', 'Remove goal')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {t(
              'goal.ui.removeGoalExplanation',
              "This ends {objective} and stops the current turn. It is archived to this repository's goal history, where it can be restarted.",
              { objective },
            )}
          </DialogDescription>
          {notice ? (
            <p role="status" className="text-sm text-po-dim">
              {notice}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              size="md"
              data-testid="goal-remove-cancel"
              autoFocus
              onClick={onCancel}
              disabled={pending}
            >
              {t('goal.ui.cancel', 'Cancel')}
            </Button>
            <Button variant="danger" size="md" data-testid="goal-remove-confirm" onClick={onConfirm} disabled={pending}>
              {t('goal.ui.remove', 'Remove')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
