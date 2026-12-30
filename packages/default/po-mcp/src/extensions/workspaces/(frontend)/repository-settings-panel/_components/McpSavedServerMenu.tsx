import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  KebabIcon,
  Label,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useId, useRef, useState } from 'react';

import type { McpServerManagement } from '../../../../../types/webMcp';
import { mcpServerSourceLabel, mcpTargetOfManagement } from '../_lib/mcpServerSources';
import { mutateSavedMcpServer, type McpRequest } from '../_lib/mcpSettingsApi';

export interface McpSavedServerDialogProps {
  action: 'edit' | 'remove';
  name: string;
  management: McpServerManagement;
  liveRemoval?: boolean;
  pending?: boolean;
  error?: string;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  onSubmit: (pairs: Record<string, string>, trusted: boolean) => void;
}

/** Values are deliberately never prefilled: saved secrets and arguments do not leave the hub. */
export function McpSavedServerDialog({
  action,
  name,
  management,
  liveRemoval,
  pending,
  error,
  onClose,
  onCloseAutoFocus,
  onSubmit,
}: McpSavedServerDialogProps) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState('');
  const [trusted, setTrusted] = useState(false);
  const [validation, setValidation] = useState<string>();
  const local = management.kind === 'local';
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <div className="flex min-w-0 flex-col gap-2">
            <DialogTitle>
              {action === 'edit' ? t('mcp.ui.edit', 'Edit') : t('mcp.ui.remove', 'Remove')} {name}
            </DialogTitle>
            <DialogDescription>
              {action === 'edit'
                ? t(
                    'mcp.ui.updateHeadersOrEnvironmentOnlyExistingValuesAreRetained',
                    'Update headers or environment only. Existing values are retained unless overwritten. Values cannot be deleted here. Saved OAuth credentials are retained.',
                  )
                : liveRemoval === true
                  ? t(
                      'mcp.ui.removeThisSavedDefinitionLive',
                      'Remove this saved definition? Open sessions using this definition are asked to drop its tools. Saved credentials stay in your vault. A lower-priority definition may appear.',
                    )
                  : liveRemoval === false
                    ? t(
                        'mcp.ui.removeThisSavedDefinitionReload',
                        'Remove this saved definition? Open sessions pick up the change when they reload. Saved credentials stay in your vault. A lower-priority definition may appear.',
                      )
                    : t(
                        'mcp.ui.removeThisSavedDefinition',
                        'Remove this saved definition? Open sessions using this definition may drop its tools. Saved credentials stay in your vault. A lower-priority definition may appear.',
                      )}
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <p className="break-all text-sm text-po-dim">
            {management.source ? mcpServerSourceLabel(management.source) : management.owner} ·{' '}
            {local ? t('mcp.ui.localCommand', 'Local command') : t('mcp.ui.remote', 'Remote')} · {management.target}
          </p>
          {action === 'edit' ? (
            <>
              <p className="text-sm text-po-dim">
                {t(
                  'mcp.ui.nameEndpointTransportCommandAndArgumentsAreFixedUpdates',
                  'Name, endpoint, transport, command and arguments are fixed. Updates are saved directly in the configuration file, not the vault. Existing values are not shown. Do not enter redacted placeholders or vault references.',
                )}
              </p>
              <div className="space-y-2">
                <Label htmlFor={id}>
                  {local
                    ? t('mcp.ui.environmentUpdatesOnePerLine', 'Environment updates (one NAME=value per line)')
                    : t('mcp.ui.headerUpdatesOnePerLine', 'Header updates (one NAME=value per line)')}
                </Label>
                <Textarea
                  id={id}
                  className="min-h-24 w-full"
                  value={text}
                  disabled={pending}
                  onChange={(event) => setText(event.target.value)}
                  autoComplete="off"
                />
              </div>
              {local ? (
                <Label className="flex items-center gap-2">
                  <Checkbox
                    checked={trusted}
                    disabled={pending}
                    onCheckedChange={(value) => setTrusted(value === true)}
                  />
                  {t(
                    'mcp.ui.iTrustThisCommandToRunWithMyPermissions',
                    'I trust this command to run with my permissions.',
                  )}
                </Label>
              ) : null}
            </>
          ) : null}
          {error || validation ? (
            <p role="alert" className="text-sm text-po-red">
              {error ?? validation}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="border-t border-po-border-soft px-4 py-3">
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            {t('mcp.ui.cancel', 'Cancel')}
          </Button>
          <Button
            variant={action === 'remove' ? 'danger' : 'primary'}
            loading={pending}
            disabled={pending || (action === 'edit' && (!text.trim() || (local && !trusted)))}
            onClick={() => {
              const entries: [string, string][] = [];
              for (const line of text.split('\n').filter((line) => line.trim())) {
                const at = line.indexOf('=');
                if (at < 1 || !line.slice(0, at).trim() || line.includes('${vault:')) {
                  setValidation(
                    t('mcp.ui.invalidUpdates', 'Use NAME=value on each line. Vault references cannot be edited here.'),
                  );
                  return;
                }
                entries.push([line.slice(0, at).trim(), line.slice(at + 1)]);
              }
              setValidation(undefined);
              onSubmit(Object.fromEntries(entries), trusted);
            }}
          >
            {action === 'edit'
              ? t('mcp.ui.saveUpdates', 'Save updates')
              : t('mcp.ui.removeSavedDefinition', 'Remove saved definition')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function McpSavedServerMenu({
  name,
  management,
  repositoryId,
  requestWithStepUp,
  disabled,
  onChanged,
  onAuthorize,
  authorizeDisabled,
  liveRemoval,
}: {
  name: string;
  management?: McpServerManagement;
  repositoryId?: string;
  requestWithStepUp: McpRequest;
  disabled?: boolean;
  onChanged: (message: string, removed: boolean) => void;
  onAuthorize?: () => void;
  authorizeDisabled?: boolean;
  liveRemoval?: boolean;
}) {
  const t = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const [action, setAction] = useState<'edit' | 'remove'>();
  const [selection, setSelection] = useState<McpServerManagement & { name: string; repositoryId?: string }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const writable = management && management.owner !== 'read-only' && management.revision;
  const canEdit = Boolean(writable && management.canEdit && management.target && management.kind);
  const canRemove = Boolean(writable && management.canRemove);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            variant="ghost"
            size="icon"
            aria-label={t('mcp.ui.actionsFor', 'Actions for {name}', { name: name })}
            disabled={disabled || pending}
          >
            <KebabIcon aria-hidden className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {onAuthorize ? (
            <DropdownMenuItem disabled={disabled || authorizeDisabled} onSelect={onAuthorize}>
              {t('mcp.ui.manageSignIn', 'Sign in or manage credentials')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            disabled={!canEdit}
            onSelect={() => {
              setError(undefined);
              if (!canEdit || !management) return;
              setSelection({ ...management, name, repositoryId });
              setAction('edit');
            }}
          >
            {t('mcp.ui.edit', 'Edit')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!canRemove}
            onSelect={() => {
              setError(undefined);
              if (!canRemove || !management) return;
              setSelection({ ...management, name, repositoryId });
              setAction('remove');
            }}
          >
            {t('mcp.ui.remove', 'Remove')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {action && selection ? (
        <McpSavedServerDialog
          action={action}
          name={selection.name}
          management={selection}
          liveRemoval={liveRemoval}
          pending={pending}
          error={error}
          onClose={() => setAction(undefined)}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
          onSubmit={async (pairs, trusted) => {
            if (selection.name !== name || selection.repositoryId !== repositoryId) {
              setError(
                t(
                  'mcp.ui.selectionChanged',
                  'The selected repository or server changed. Close this dialog and try again.',
                ),
              );
              return;
            }
            if (
              pending ||
              !selection.revision ||
              selection.owner === 'read-only' ||
              (action === 'edit' ? !canEdit : !canRemove)
            )
              return;
            setPending(true);
            setError(undefined);
            try {
              const target = mcpTargetOfManagement(selection);
              const result = await mutateSavedMcpServer(requestWithStepUp, action, {
                scope: selection.owner === 'host' ? 'host' : 'repository',
                repositoryId,
                ...(target ? { target } : {}),
                name,
                revision: selection.revision,
                ...(action === 'edit'
                  ? {
                      trusted,
                      entry:
                        selection.kind === 'local'
                          ? { command: selection.target!, env: pairs }
                          : { type: 'http' as const, url: selection.target!, headers: pairs },
                    }
                  : {}),
              });
              if ('error' in result) {
                setError(result.error);
                return;
              }
              setAction(undefined);
              const value = result.value;
              const baseMessage =
                action === 'remove'
                  ? value.liveSessionsChanged
                    ? t(
                        'mcp.ui.savedDefinitionRemovedLive',
                        'Saved definition removed. Open sessions using this definition were notified to drop its tools. Saved credentials are retained.',
                      )
                    : t(
                        'mcp.ui.savedDefinitionRemovedCredentialsRetained',
                        'Saved definition removed. Saved credentials are retained.',
                      )
                  : t(
                      'mcp.ui.savedDefinitionUpdatedReload',
                      'Saved definition updated. Saved credentials are retained. Run /mcp reload in open sessions to pick up changes.',
                    );
              const syncMessage = value.syncRequired
                ? t('mcp.ui.runPoSyncThenRefresh', ' Run po sync, then refresh.')
                : '';
              const shadowMessage =
                value.shadowedDefinition === 'present'
                  ? t('mcp.ui.lowerPriorityVisible', 'A lower-priority definition is now visible.')
                  : value.shadowedDefinition === 'possible'
                    ? t('mcp.ui.lowerPriorityPossible', 'A lower-priority definition may appear.')
                    : t('mcp.ui.noLowerPriority', 'No lower-priority definition was reported.');
              onChanged(`${baseMessage}${syncMessage} ${shadowMessage}`, action === 'remove');
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : t('mcp.ui.savedDefinitionChangeFailed', 'The saved definition could not be changed.'),
              );
            } finally {
              setPending(false);
            }
          }}
        />
      ) : null}
    </>
  );
}
