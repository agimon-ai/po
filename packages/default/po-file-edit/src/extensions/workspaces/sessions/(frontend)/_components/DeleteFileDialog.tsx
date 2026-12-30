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
 * The confirmation that stands between the delete button and the unlink.
 *
 * Deleting is the one action here with nothing behind it: a manual save can be
 * undone from the file's own history, and a comment can be removed before it
 * is sent, but this session's snapshots go when the session does, so a file
 * removed by mistake is not coming back from anything the cockpit holds.
 */
export interface DeleteFileDialogProps {
  relPath: string;
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function DeleteFileDialog({ relPath, open, onConfirm, onCancel }: DeleteFileDialogProps) {
  const t = useT();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent width="sm" data-testid="files-delete-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('fileEdit.ui.deleteFile', 'delete file')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {t('fileEdit.ui.thisRemoves', 'this removes')} <span className="font-semibold text-po-hi">{relPath}</span>{' '}
            {t(
              'fileEdit.ui.fromDiskTheSessionKeepsItsRecordOfTheChangeButTheFileItselfIsGone',
              'from disk. the session keeps its record of the change, but the file itself is gone.',
            )}
          </DialogDescription>
          <DialogFooter>
            <Button variant="outline" size="md" data-testid="files-delete-cancel" autoFocus onClick={onCancel}>
              {t('fileEdit.ui.cancel', 'cancel')}
            </Button>
            <Button variant="danger" size="md" data-testid="files-delete-confirm" onClick={onConfirm}>
              {t('fileEdit.ui.delete', 'delete')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
