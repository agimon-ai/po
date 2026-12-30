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
  RadioGroup,
  RadioGroupCard,
} from '@agimon-ai/po-web-components';
import { useState, type CSSProperties } from 'react';

export interface MoveSessionDialogProps {
  style?: CSSProperties;
  name: string;
  workspaceName: string;
  destinations: readonly { id: string; name: string; root: string }[];
  moving?: boolean;
  blocked?: boolean;
  error?: string;
  onClose: () => void;
  onMove: (workspaceId: string) => void;
}

export function MoveSessionDialog({
  style,
  name,
  workspaceName,
  destinations,
  moving = false,
  blocked = false,
  error,
  onClose,
  onMove,
}: MoveSessionDialogProps) {
  const t = useT();
  const [selected, setSelected] = useState(destinations[0]?.id ?? '');
  // The name is drawn in bold, so the sentence is split around its placeholder.
  const [beforeName = '', afterName = ''] = t(
    'webDashboard.move.description',
    'Move {name} from {workspace}. Your conversation stays with you.',
    { workspace: workspaceName },
  ).split('{name}');
  return (
    <Dialog open onOpenChange={(next) => !next && !moving && onClose()}>
      <DialogContent width="md" style={style}>
        <DialogHeader>
          <DialogTitle>{t('webDashboard.move.title', 'Move to workspace')}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <DialogDescription>
            {beforeName}
            <strong className="font-semibold text-po-hi">{name}</strong>
            {afterName}
          </DialogDescription>
          <p className="text-sm text-po-dim">{t('webDashboard.move.workspaces', 'Workspaces on this computer')}</p>
          {destinations.length === 0 ? (
            <p className="text-base">
              {t('webDashboard.move.noWorkspaces', 'No other workspaces available on this computer.')}
            </p>
          ) : (
            <RadioGroup
              aria-label={t('webDashboard.move.destination', 'Destination workspace')}
              value={selected}
              onValueChange={setSelected}
              disabled={moving || blocked}
            >
              {destinations.map((workspace) => (
                <RadioGroupCard key={workspace.id} value={workspace.id} className="flex flex-col gap-1 p-3">
                  <span className="text-base font-semibold text-po-hi">{workspace.name}</span>
                  <span className="break-all font-mono text-sm text-po-dim">{workspace.root}</span>
                </RadioGroupCard>
              ))}
            </RadioGroup>
          )}
          <p className="text-sm leading-relaxed text-po-dim">
            {t(
              'webDashboard.move.restartNote',
              'Po restarts in the destination folder with its settings and permissions. Working files stay where they are.',
            )}
          </p>
          {blocked ? (
            <p role="status" className="text-sm text-po-yellow">
              {t('webDashboard.move.blocked', 'Stop the current run before moving this session.')}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-po-red">
              {t('webDashboard.move.failed', 'Could not confirm the move. Refresh the session to check its workspace.')}{' '}
              {error}
            </p>
          ) : null}
          {moving ? (
            <p role="status" className="text-sm text-po-dim">
              {t('webDashboard.move.moving', 'Moving {name} to {workspace} and reloading Po…', {
                name,
                workspace: destinations.find((workspace) => workspace.id === selected)?.name ?? '',
              })}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="px-4 pb-4">
          <Button variant="ghost" disabled={moving} onClick={onClose}>
            {t('webDashboard.common.cancel', 'Cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={moving || blocked || !destinations.some((workspace) => workspace.id === selected)}
            onClick={() => onMove(selected)}
            loading={moving}
            loadingLabel={t('webDashboard.move.movingLabel', 'Moving')}
          >
            {t('webDashboard.move.confirm', 'Move and reload')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
