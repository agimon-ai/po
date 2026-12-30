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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

/** Actions for a current-session artifact: desktop reveal, temporary share link, and moving into a space. */
export function ArtifactMoveAction({
  spaces,
  pendingSpace,
  disabled,
  error,
  onMove,
  onReveal,
  revealing,
  revealError,
  onShare,
  menu,
  label,
}: {
  spaces: readonly { id: string; label: string }[];
  /** The space a move is running to; only its button reads Moving. */
  pendingSpace?: string;
  disabled?: boolean;
  error?: string;
  onMove: (space: string) => void;
  onReveal?: () => void;
  revealing?: boolean;
  revealError?: string;
  onShare?: () => void;
  menu?: boolean;
  /** The file's name. */
  label?: string;
}) {
  const t = useT();
  const pending = pendingSpace !== undefined;
  const [confirming, setConfirming] = useState(error !== undefined);
  // A move that settles without an error is done; a failure keeps the choice open to retry.
  const settled = !pending && error === undefined;
  const [wasSettled, setWasSettled] = useState(settled);
  if (settled !== wasSettled) {
    setWasSettled(settled);
    if (settled) setConfirming(false);
  }
  const name = label ?? t('artifact.ui.file', 'file');
  const spaceName = (space: { id: string; label: string }) =>
    space.id === 'personal' ? t('space.ui.personal', 'Personal') : space.label;
  const title =
    spaces.length === 1
      ? t('artifact.ui.moveTo', 'Move to {space}', { space: spaceName(spaces[0]!) })
      : t('artifact.ui.moveToSpace', 'Move to a space');
  // Only one destination can be named before the person picks it.
  const question =
    spaces.length === 1
      ? t('artifact.ui.moveQuestion', 'Move {name} to {space}?', { name, space: spaceName(spaces[0]!) })
      : t('artifact.ui.moveQuestionAny', 'Move {name}?', { name });
  const consequence = `${t(
    'artifact.ui.moveConsequence',
    '{name} will be available in every session. Links to it from this session stop working.',
    { name },
  )}${
    // An HTML page often loads files beside it, and only the page itself moves.
    /\.html$/iu.test(name)
      ? ` ${t('artifact.ui.moveHtmlOnly', 'Only this file moves. Other files in its folder stay in this session.')}`
      : ''
  }`;
  const buttons = (
    <>
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
        {t('artifact.ui.cancel', 'Cancel')}
      </Button>
      {spaces.map((space) => (
        <Button
          key={space.id}
          size="sm"
          variant={space.id === 'personal' ? 'primary' : 'outline'}
          disabled={pending || disabled}
          onClick={() => onMove(space.id)}
        >
          {pendingSpace === space.id
            ? t('artifact.ui.moving', 'Moving...')
            : t('artifact.ui.moveTo', 'Move to {space}', { space: spaceName(space) })}
        </Button>
      ))}
    </>
  );
  const hasMove = spaces.length > 0;
  if (!hasMove && !onReveal && !onShare) return null;
  const alert = error ? (
    <p role="alert" className="max-w-sm text-sm text-po-red">
      {error}
    </p>
  ) : null;
  const revealAlert = revealError ? (
    <p role="alert" className="max-w-sm text-sm text-po-red">
      {revealError}
    </p>
  ) : null;
  if (menu)
    return (
      <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || pending}
              aria-label={t('artifact.ui.actions', 'Actions for {name}', { name })}
            >
              <KebabIcon aria-hidden className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {onReveal ? (
              <DropdownMenuItem disabled={revealing} onSelect={onReveal}>
                {revealing ? t('artifact.ui.revealing', 'Showing...') : t('artifact.ui.reveal', 'Show in file browser')}
              </DropdownMenuItem>
            ) : null}
            {onShare ? (
              <DropdownMenuItem onSelect={onShare}>{t('artifact.ui.share', 'Share temporary link')}</DropdownMenuItem>
            ) : null}
            {hasMove ? <DropdownMenuItem onSelect={() => setConfirming(true)}>{title}</DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {hasMove ? (
          <Dialog
            open={confirming || pending}
            onOpenChange={(open) => {
              if (!pending) setConfirming(open);
            }}
          >
            <DialogContent width="sm">
              <DialogHeader>
                <DialogTitle className="text-base">{question}</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <DialogDescription>{consequence}</DialogDescription>
                {alert}
              </DialogBody>
              <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">{buttons}</DialogFooter>
            </DialogContent>
          </Dialog>
        ) : null}
      </>
    );
  return (
    <div className="flex flex-col items-end gap-2">
      {hasMove && (confirming || pending) ? (
        <>
          <p className="max-w-sm text-sm text-po-dim">{consequence}</p>
          <div className="flex flex-wrap justify-end gap-2">{buttons}</div>
          {alert}
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onReveal ? (
            <Button size="sm" variant="outline" disabled={disabled || revealing} onClick={onReveal}>
              {revealing ? t('artifact.ui.revealing', 'Showing...') : t('artifact.ui.reveal', 'Show in file browser')}
            </Button>
          ) : null}
          {onShare ? (
            <Button size="sm" variant="outline" disabled={disabled} onClick={onShare}>
              {t('artifact.ui.share', 'Share temporary link')}
            </Button>
          ) : null}
          {hasMove ? (
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => setConfirming(true)}>
              {title}
            </Button>
          ) : null}
        </div>
      )}
      {revealAlert}
    </div>
  );
}
