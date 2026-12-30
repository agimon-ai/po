import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  TrashIcon,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

export interface RevokeDeviceMenuProps {
  /** The device name shown in the menu label and the confirmation. */
  label: string;
  /** The device this page runs on: removing it signs this page out. */
  self?: boolean;
  busy?: boolean;
  testId: string;
  onConfirm: () => Promise<void>;
  /** Replaces the device wording, for removing something other than a device, such as a passkey. */
  copy?: { action: string; title: string; warning: string; keep: string };
}

/** One overflow menu per device row, with a confirmed "Remove access". No one-tap revoke. */
export function RevokeDeviceMenu({
  label,
  self = false,
  busy = false,
  testId,
  onConfirm,
  copy,
}: RevokeDeviceMenuProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const action =
    copy?.action ??
    (self
      ? t('remote.ui.disconnectThisDevice', 'Disconnect this device')
      : t('remote.ui.removeAccess', 'Remove access'));
  const confirm = async (): Promise<void> => {
    setPending(true);
    try {
      await onConfirm();
      setOpen(false);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-md"
            disabled={busy}
            data-testid={`${testId}-menu`}
            aria-label={t('remote.ui.deviceActions', 'Actions for {device}', { device: label })}
          >
            <KebabIcon aria-hidden className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" data-testid={testId} onSelect={() => setOpen(true)}>
            <TrashIcon aria-hidden className="size-4" />
            {action}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
        <DialogContent data-testid={`${testId}-confirm`} className="max-w-md">
          <DialogHeader className="flex-col items-start">
            <DialogTitle>
              {copy?.title ?? t('remote.ui.removeAccessFor', 'Remove access for {device}?', { device: label })}
            </DialogTitle>
            <DialogDescription>
              {copy?.warning ??
                (self
                  ? t(
                      'remote.ui.removeSelfWarning',
                      'This page signs out right away. To use it again, pair this device again.',
                    )
                  : t('remote.ui.removeDeviceWarning', 'It signs out right away. It can pair again later.'))}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="px-3 pb-3 sm:px-4 sm:pb-4">
            <Button variant="outline" disabled={pending} onClick={() => setOpen(false)}>
              {copy?.keep ?? t('remote.ui.keepAccess', 'Keep access')}
            </Button>
            <Button
              variant="danger"
              disabled={pending}
              aria-busy={pending}
              data-testid={`${testId}-confirm-button`}
              onClick={() => void confirm()}
            >
              {action}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
