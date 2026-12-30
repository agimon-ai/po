import { useT, type SpaceTransportBinding } from '@agimon-ai/po-core/web';
import {
  Badge,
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
  EmptyState,
  Input,
  KebabIcon,
  LoadingState,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

import type {
  SpacePickerSession,
  SpaceSummary,
  SpaceTemplate,
  SpaceTemplatePin,
  SpaceTemplates,
  SpaceTrashEntry,
} from '../../../types/space';
import { fetchSpaceTemplates, requestSpaceTemplate } from '../_lib/spaceApi';
import { pageTitleFromPath } from '../_lib/spacePages';

export interface SpaceNameDialogProps {
  open: boolean;
  mode: 'create' | 'rename';
  initialValue?: string;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (label: string) => void;
}

export function SpaceNameDialog(props: SpaceNameDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={(next) => !next && props.onClose()}>
      {props.open ? <SpaceNameDialogBody key={`${props.mode}:${props.initialValue ?? ''}`} {...props} /> : null}
    </Dialog>
  );
}

function SpaceNameDialogBody({ mode, initialValue = '', busy, error, onClose, onSubmit }: SpaceNameDialogProps) {
  const t = useT();
  const [value, setValue] = useState(initialValue);
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>
          {mode === 'create'
            ? t('space.dialog.createSpace', 'New space')
            : t('space.dialog.renameSpace', 'Rename space')}
        </DialogTitle>
        <DialogDescription>
          {mode === 'create'
            ? t('space.dialog.createSpaceHelp', 'Custom spaces keep files organized with a stable @space: id.')
            : t(
                'space.dialog.renameSpaceHelp',
                'Renaming updates the display label without breaking existing @space: references.',
              )}
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        <Input
          aria-label={t('space.dialog.spaceName', 'Space name')}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t('space.dialog.spaceNamePlaceholder', 'e.g. Product Specs')}
          disabled={busy}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && value.trim()) onSubmit(value.trim());
          }}
        />
        {error ? <p className="text-xs text-po-red">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t('space.ui.cancel', 'Cancel')}
        </Button>
        <Button variant="primary" onClick={() => onSubmit(value.trim())} disabled={busy || !value.trim()}>
          {mode === 'create' ? t('space.ui.create', 'Create space') : t('space.ui.save', 'Save name')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export interface SpaceCreateItemDialogProps {
  open: boolean;
  kind: 'file' | 'folder';
  spaceLabel: string;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (path: string, initialContent?: string) => void;
}

export function SpaceCreateItemDialog(props: SpaceCreateItemDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={(next) => !next && props.onClose()}>
      {props.open ? <SpaceCreateItemDialogBody key={props.kind} {...props} /> : null}
    </Dialog>
  );
}

function SpaceCreateItemDialogBody({ kind, spaceLabel, busy, error, onClose, onSubmit }: SpaceCreateItemDialogProps) {
  const t = useT();
  const [name, setName] = useState('');
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>
          {kind === 'folder' ? t('space.dialog.newFolder', 'New folder') : t('space.dialog.newFile', 'New file')}
        </DialogTitle>
        <DialogDescription>
          {t('space.dialog.newItemIn', 'Create inside {space}.', { space: spaceLabel })}
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        <Input
          aria-label={
            kind === 'folder' ? t('space.dialog.folderPath', 'Folder path') : t('space.dialog.filePath', 'File path')
          }
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={
            kind === 'folder'
              ? t('space.dialog.folderPlaceholder', 'reports/q4')
              : t('space.dialog.filePlaceholder', 'draft.md')
          }
          disabled={busy}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && name.trim()) onSubmit(name.trim(), '');
          }}
        />
        {error ? <p className="text-xs text-po-red">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t('space.ui.cancel', 'Cancel')}
        </Button>
        <Button variant="primary" onClick={() => onSubmit(name.trim(), '')} disabled={busy || !name.trim()}>
          {t('space.ui.createItem', 'Create')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export interface SpaceRenameItemDialogProps {
  open: boolean;
  fromPath: string;
  mode?: 'file' | 'pageTitle';
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (toPath: string) => void;
}

export function SpaceRenameItemDialog(props: SpaceRenameItemDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={(next) => !next && props.onClose()}>
      {props.open ? <SpaceRenameItemDialogBody key={`${props.mode ?? 'file'}:${props.fromPath}`} {...props} /> : null}
    </Dialog>
  );
}

function SpaceRenameItemDialogBody({
  fromPath,
  mode = 'file',
  busy,
  error,
  onClose,
  onSubmit,
}: SpaceRenameItemDialogProps) {
  const t = useT();
  const isPageTitle = mode === 'pageTitle';
  const [value, setValue] = useState(() => (isPageTitle ? pageTitleFromPath(fromPath) : fromPath));
  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (isPageTitle) {
      const slash = fromPath.lastIndexOf('/');
      const dir = slash >= 0 ? fromPath.slice(0, slash + 1) : '';
      const fileName = trimmed.toLowerCase().endsWith('.md') ? trimmed : `${trimmed}.md`;
      onSubmit(`${dir}${fileName}`);
      return;
    }
    onSubmit(trimmed);
  };
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>
          {isPageTitle ? t('space.dialog.renamePage', 'Rename page') : t('space.dialog.renameItem', 'Rename item')}
        </DialogTitle>
        <DialogDescription>{isPageTitle ? pageTitleFromPath(fromPath) : fromPath}</DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        <Input
          aria-label={isPageTitle ? t('space.editor.titleLabel', 'Page title') : t('space.dialog.newPath', 'New path')}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={busy}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && value.trim()) submit();
          }}
        />
        {error ? <p className="text-xs text-po-red">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t('space.ui.cancel', 'Cancel')}
        </Button>
        <Button variant="primary" onClick={submit} disabled={busy || !value.trim()}>
          {t('space.ui.rename', 'Rename')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export interface SpaceMoveItemDialogProps {
  open: boolean;
  fromSpaceId: string;
  fromPath: string;
  spaces: readonly SpaceSummary[];
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (toSpaceId: string) => void;
}

export function SpaceMoveItemDialog(props: SpaceMoveItemDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={(next) => !next && props.onClose()}>
      {props.open ? <SpaceMoveItemDialogBody key={`${props.fromSpaceId}:${props.fromPath}`} {...props} /> : null}
    </Dialog>
  );
}

function SpaceMoveItemDialogBody({
  fromSpaceId,
  fromPath,
  spaces,
  busy,
  error,
  onClose,
  onSubmit,
}: SpaceMoveItemDialogProps) {
  const t = useT();
  const destinations = spaces.filter((s) => s.id !== fromSpaceId && s.capabilities?.moveIn !== false);
  const [target, setTarget] = useState(destinations[0]?.id ?? '');
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t('space.dialog.moveItem', 'Move to space')}</DialogTitle>
        <DialogDescription>{fromPath}</DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-2">
        {destinations.length === 0 ? (
          <p className="text-sm text-po-dim">
            {t('space.dialog.noMoveTargets', 'No other writable spaces are available.')}
          </p>
        ) : (
          destinations.map((dest) => (
            <button
              key={dest.id}
              type="button"
              onClick={() => setTarget(dest.id)}
              className={`flex items-center justify-between rounded-md border px-3 py-2 text-left text-sm ${
                target === dest.id ? 'border-po-edge-green bg-po-selected text-po-hi' : 'border-po-border text-po-text'
              }`}
            >
              <span>{dest.label}</span>
              {dest.kind ? <Badge>{dest.kind}</Badge> : null}
            </button>
          ))
        )}
        {error ? <p className="text-xs text-po-red">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t('space.ui.cancel', 'Cancel')}
        </Button>
        <Button variant="primary" onClick={() => onSubmit(target)} disabled={busy || !target}>
          {t('space.ui.move', 'Move')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export interface SpaceDeleteDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onConfirm: () => void;
}

export function SpaceDeleteDialog({
  open,
  title,
  description,
  confirmLabel,
  busy,
  error,
  onClose,
  onConfirm,
}: SpaceDeleteDialogProps) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {error ? (
          <DialogBody>
            <p className="text-xs text-po-red">{error}</p>
          </DialogBody>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('space.ui.cancel', 'Cancel')}
          </Button>
          <Button variant="danger" onClick={onConfirm} disabled={busy}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface SpaceTrashDialogProps {
  open: boolean;
  entries: readonly SpaceTrashEntry[];
  loading?: boolean;
  busyEntryId?: string;
  collisionEntry?: SpaceTrashEntry;
  error?: string;
  onClose: () => void;
  onRestore: (entry: SpaceTrashEntry, renameOnConflict?: boolean) => void;
  onPurge: (entry: SpaceTrashEntry) => void;
}

export function SpaceTrashDialog({
  open,
  entries,
  loading,
  busyEntryId,
  collisionEntry,
  error,
  onClose,
  onRestore,
  onPurge,
}: SpaceTrashDialogProps) {
  const t = useT();
  const [confirmPurge, setConfirmPurge] = useState<SpaceTrashEntry | undefined>();
  const handleClose = () => {
    setConfirmPurge(undefined);
    onClose();
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('space.trash.title', 'Recently deleted')}</DialogTitle>
            <DialogDescription>
              {t('space.trash.help', 'Restore deleted items or permanently remove them from this computer.')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex max-h-96 flex-col gap-2 overflow-y-auto">
            {error ? <p className="text-xs text-po-red">{error}</p> : null}
            {collisionEntry ? (
              <div className="flex flex-col gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-xs">
                <p className="text-po-hi">
                  {t(
                    'space.trash.collision',
                    '"{name}" already exists in {space}. Both live and deleted copies are intact.',
                    {
                      name: collisionEntry.name,
                      space: collisionEntry.spaceLabel,
                    },
                  )}
                </p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busyEntryId === collisionEntry.entryId}
                    onClick={() => onRestore(collisionEntry, true)}
                  >
                    {t('space.trash.restoreAsCopy', 'Restore as "{name} (restored)"', { name: collisionEntry.name })}
                  </Button>
                </div>
              </div>
            ) : null}
            {loading ? (
              <p className="text-sm text-po-dim">{t('space.ui.loadingPage', 'Loading...')}</p>
            ) : entries.length === 0 ? (
              <EmptyState
                title={t('space.trash.empty', 'Recently deleted is empty')}
                description={t(
                  'space.trash.emptyHelp',
                  'Deleted files, folders, and custom spaces appear here until restored or permanently removed.',
                )}
              />
            ) : (
              entries.map((entry) => (
                <div
                  key={entry.entryId}
                  className="flex items-center justify-between gap-2 rounded-md border border-po-border bg-po-panel px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-po-hi">{entry.name}</div>
                    <div className="text-xs text-po-dim">
                      {entry.kind === 'space'
                        ? t('space.trash.spaceMeta', 'Space · {count} files', { count: entry.itemCount })
                        : `${entry.spaceLabel} · ${entry.originalPath ?? entry.name}`}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyEntryId === entry.entryId}
                      onClick={() => onRestore(entry, false)}
                    >
                      {t('space.trash.restore', 'Restore')}
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          size="icon"
                          variant="ghost"
                          disabled={busyEntryId === entry.entryId}
                          aria-label={t('space.ui.moreActions', 'More actions')}
                        >
                          <KebabIcon aria-hidden className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => setConfirmPurge(entry)} className="text-po-red">
                          {t('space.trash.purge', 'Permanently remove')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              ))
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={handleClose}>
              {t('space.ui.close', 'Close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SpaceDeleteDialog
        open={open && confirmPurge !== undefined}
        title={t('space.trash.confirmPurgeTitle', 'Permanently remove "{name}"?', { name: confirmPurge?.name ?? '' })}
        description={t(
          'space.trash.confirmPurgeHelp',
          'This cannot be undone. "{name}" will be permanently removed from this computer.',
          { name: confirmPurge?.name ?? '' },
        )}
        confirmLabel={t('space.trash.purge', 'Permanently remove')}
        busy={confirmPurge !== undefined && busyEntryId === confirmPurge.entryId}
        onClose={() => setConfirmPurge(undefined)}
        onConfirm={() => {
          if (!confirmPurge) return;
          onPurge(confirmPurge);
          setConfirmPurge(undefined);
        }}
      />
    </>
  );
}

export interface OpenInSessionDialogProps {
  open: boolean;
  fileName: string;
  spaceLabel: string;
  hostLabel: string;
  sessions: readonly SpacePickerSession[];
  loading?: boolean;
  error?: string;
  busy?: boolean;
  onClose: () => void;
  onRetry?: () => void;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: () => void;
}

export function OpenInSessionDialog({
  open,
  fileName,
  spaceLabel,
  hostLabel,
  sessions,
  loading,
  error,
  busy,
  onClose,
  onRetry,
  onSelectSession,
  onCreateSession,
}: OpenInSessionDialogProps) {
  const t = useT();
  const eligible = sessions.filter((s) => s.eligible);
  const ineligible = sessions.filter((s) => !s.eligible);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('space.picker.title', 'Open in session')}</DialogTitle>
          <DialogDescription>
            {t(
              'space.picker.description',
              'Edit {file} in place when Author is active in the target session. Saves update {space} on {host}.',
              { file: fileName, space: spaceLabel, host: hostLabel },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex max-h-80 flex-col gap-3 overflow-y-auto">
          {loading ? (
            <LoadingState label={t('space.picker.checking', 'Checking host-authorized session eligibility...')} />
          ) : error ? (
            <EmptyState
              surface="plain"
              tone="error"
              title={t('space.picker.loadErrorTitle', "Couldn't load sessions")}
              description={t('space.picker.loadErrorHelp', 'Check the connection to {host}, then try again.', {
                host: hostLabel,
              })}
              action={onRetry ? { label: t('space.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
            />
          ) : (
            <>
              {eligible.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {eligible.map((session) => (
                    <div
                      key={session.id}
                      className="flex items-center justify-between gap-2 rounded-md border border-po-border bg-po-panel px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-po-hi">{session.name}</div>
                        <div className="text-xs text-po-dim">{session.detail}</div>
                      </div>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => onSelectSession(session.id)}>
                        {t('space.picker.openAction', 'Open in session')}
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-po-dim">
                  {t('space.picker.noEligible', 'No existing eligible sessions on {host}.', { host: hostLabel })}
                </p>
              )}
              {ineligible.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-po-dim">
                    {t('space.picker.ineligibleHeading', 'Ineligible sessions')}
                  </div>
                  {ineligible.map((session) => (
                    <div
                      key={session.id}
                      className="flex items-center justify-between gap-2 rounded-md border border-po-border bg-po-deep px-3 py-2 opacity-60"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-po-text">{session.name}</div>
                        <div className="text-xs text-po-dim">
                          {session.ineligibleReason ?? t('space.picker.blockedDefault', 'Unavailable for this space')}
                        </div>
                      </div>
                      <Badge>{t('space.picker.blocked', 'Blocked')}</Badge>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogFooter className="flex items-center justify-between">
          <Button
            variant={eligible.length === 0 && !error && !loading ? 'primary' : 'outline'}
            disabled={busy || Boolean(error) || loading}
            onClick={onCreateSession}
          >
            {t('space.picker.startNewOnHost', 'Start new session on {host}', { host: hostLabel })}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('space.ui.cancel', 'Cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type TemplateProblem = 'exists' | 'changed' | 'read-only' | 'invalid' | 'retry';
type TemplateFields = Record<
  string,
  { type?: string; title?: string; description?: string; enum?: unknown[]; default?: unknown }
>;

function templateFields(template: SpaceTemplate | undefined): TemplateFields {
  return (template?.variablesSchema.properties ?? {}) as TemplateFields;
}

function fieldText(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
}

interface SpaceTemplateDialogViewProps {
  spaceLabel: string;
  hostLabel: string;
  catalog?: SpaceTemplates;
  loadError?: boolean;
  selection: number;
  values: Record<string, string>;
  checking?: boolean;
  saving?: boolean;
  path?: string;
  problem?: TemplateProblem;
  changed?: boolean;
  onSelect: (index: number) => void;
  onValue: (name: string, value: string) => void;
  onRetry: () => void;
  onOpenSettings?: () => void;
  onOpen: (path: string) => void;
  onCreate: () => void;
  onClose: () => void;
  restoreFocus?: () => void;
}

export function SpaceTemplateDialogView(props: SpaceTemplateDialogViewProps) {
  const t = useT();
  const id = useId();
  const templates = props.catalog?.templates ?? [];
  const selected = templates[props.selection];
  const required = selected?.variablesSchema.required;
  const problem = props.problem ?? (props.catalog?.writable === false ? 'read-only' : undefined);
  const messages = {
    exists: t('space.template.exists', '{path} already exists. Edit the fields above to choose another name.', {
      path: props.path ?? '',
    }),
    changed: t('space.template.changed', 'The template changed. Check the destination again.'),
    'read-only': t('space.template.readOnly', 'This space is read-only.'),
    invalid: t('space.template.invalid', 'Check the fields above to choose a valid file name and template values.'),
    retry: t('space.template.requestError', 'Could not check or create the file on this computer.'),
  };
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (!props.restoreFocus) return;
          event.preventDefault();
          props.restoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('space.template.title', 'New from template')}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <DialogDescription>
            {t('space.template.help', 'Choose a template to create a file in this space.')}
          </DialogDescription>
          {props.loadError ? (
            <EmptyState
              surface="plain"
              tone="error"
              title={t('space.template.loadError', 'Could not load templates from this computer.')}
              action={{ label: t('space.ui.tryAgain', 'Try again'), onAction: props.onRetry }}
            />
          ) : !props.catalog ? (
            <LoadingState label={t('space.template.loading', 'Loading templates...')} />
          ) : !selected ? (
            <EmptyState
              surface="plain"
              title={t('space.template.empty', 'No templates can create files in a Space.')}
              description={
                props.catalog.canManage
                  ? t('space.template.enable', 'Turn some on in Settings > Templates.')
                  : t('space.template.askOwner', 'Ask the host owner to turn on templates.')
              }
              action={
                props.catalog.canManage && props.onOpenSettings
                  ? { label: t('space.template.settings', 'Open Settings'), onAction: props.onOpenSettings }
                  : undefined
              }
            />
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${id}-template`} className="text-sm text-po-dim">
                  {t('space.template.choice', 'Template')}
                </label>
                <Select
                  value={String(props.selection)}
                  disabled={props.saving}
                  onValueChange={(value) => props.onSelect(Number(value))}
                >
                  <SelectTrigger id={`${id}-template`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {templates.map((template, index) => (
                      <SelectItem key={`${template.set}:${template.name}`} value={String(index)}>
                        {template.name} ({template.setLabel})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {Object.entries(templateFields(selected)).map(([name, field], index) => {
                const fieldId = `${id}-${index}`;
                const isRequired = Array.isArray(required) && required.includes(name);
                const value =
                  (Object.hasOwn(props.values, name) ? props.values[name] : undefined) ?? fieldText(field.default);
                const choices = field.enum ?? (field.type === 'boolean' ? [true, false] : undefined);
                const describedBy =
                  `${field.description ? `${fieldId}-hint` : ''}${problem === 'exists' || problem === 'invalid' ? ` ${id}-problem` : ''}`.trim() ||
                  undefined;
                return (
                  <div className="flex flex-col gap-1" key={name}>
                    <label className="text-sm text-po-dim" htmlFor={fieldId}>
                      {field.title ?? name}
                      {isRequired ? ' *' : ''}
                    </label>
                    {choices ? (
                      <select
                        id={fieldId}
                        className="w-full rounded-md border border-po-border bg-po-panel px-2 py-1.5 text-po-text"
                        aria-describedby={describedBy}
                        required={isRequired}
                        value={value}
                        disabled={props.saving}
                        onChange={(event) => props.onValue(name, event.target.value)}
                      >
                        <option value="">{t('space.template.chooseValue', 'Choose a value')}</option>
                        {choices.map((choice, i) => (
                          <option key={i} value={fieldText(choice)}>
                            {fieldText(choice)}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <Input
                        id={fieldId}
                        aria-describedby={describedBy}
                        required={isRequired}
                        value={value}
                        disabled={props.saving}
                        onChange={(event) => props.onValue(name, event.target.value)}
                      />
                    )}
                    {field.description ? (
                      <p id={`${fieldId}-hint`} className="text-sm text-po-dim">
                        {field.description}
                      </p>
                    ) : null}
                  </div>
                );
              })}
              <output className="text-sm text-po-dim break-words">
                {props.checking
                  ? t('space.template.checking', 'Checking...')
                  : props.path && problem !== 'exists' && problem !== 'read-only'
                    ? t('space.template.destination', 'Creates {space} / {path} on {host}', {
                        space: props.spaceLabel,
                        path: props.path,
                        host: props.hostLabel,
                      })
                    : null}
              </output>
            </>
          )}
          {problem || props.changed ? (
            <p
              id={`${id}-problem`}
              role={problem === 'exists' || problem === 'retry' ? 'alert' : 'status'}
              className="text-sm text-po-dim"
            >
              {messages[problem ?? 'changed']}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="flex-wrap px-3 pb-3 sm:px-4 sm:pb-4">
          {problem === 'exists' && props.path ? (
            <Button variant="ghost" onClick={() => props.onOpen(props.path!)}>
              {t('space.template.openExisting', 'Open it')}
            </Button>
          ) : null}
          {problem === 'retry' || problem === 'changed' ? (
            <Button variant="ghost" onClick={props.onRetry}>
              {t('space.ui.tryAgain', 'Try again')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={props.onClose}>
            {t('space.ui.cancel', 'Cancel')}
          </Button>
          {selected ? (
            <Button
              variant="primary"
              onClick={props.onCreate}
              disabled={!props.path || !!problem || props.checking || props.saving}
              aria-busy={props.checking || props.saving}
            >
              {t('space.template.create', 'Create')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface SpaceTemplateDialogProps {
  space: string;
  spaceLabel: string;
  hostLabel: string;
  transport: SpaceTransportBinding;
  onOpenSettings?: () => void;
  onOpen: (path: string) => void;
  onClose: () => void;
  restoreFocus: () => void;
}

export function SpaceTemplateDialog({ space, transport, ...props }: SpaceTemplateDialogProps) {
  const [catalog, setCatalog] = useState<SpaceTemplates>();
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selection, setSelection] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const [path, setPath] = useState<string>();
  const [pin, setPin] = useState<SpaceTemplatePin>();
  const [saving, setSaving] = useState(false);
  const [changed, setChanged] = useState(false);
  const [problem, setProblem] = useState<TemplateProblem>();
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const write = useRef<AbortController>(null);
  const selected = catalog?.templates[selection];
  const writable = catalog?.writable;
  const input = useMemo(() => {
    if (!selected) return undefined;
    const variables = Object.fromEntries(
      Object.entries(templateFields(selected)).flatMap(([name, field]) => {
        if (!Object.hasOwn(values, name)) return field.default === undefined ? [] : [[name, field.default]];
        const value = values[name];
        if (value === undefined || value === '') return [];
        if (field.enum) return [[name, field.enum.find((choice) => fieldText(choice) === value)]];
        if (field.type === 'boolean') return [[name, value === 'true']];
        if (field.type === 'number' || field.type === 'integer') return [[name, Number(value)]];
        if (field.type === 'object' || field.type === 'array') {
          try {
            return [[name, JSON.parse(value)]];
          } catch {
            return [[name, value]];
          }
        }
        return [[name, value]];
      }),
    );
    return { space, set: selected.set, boilerplate: selected.name, variables };
  }, [selected, values, space]);
  const required = selected?.variablesSchema.required;
  const ready = !Array.isArray(required) || required.every((name) => Object.hasOwn(input?.variables ?? {}, name));
  const checking = Boolean(input && writable && ready && !path && !problem);

  useEffect(() => {
    const controller = new AbortController();
    void fetchSpaceTemplates(space, controller.signal, transport).then(
      (result) => {
        if (!controller.signal.aborted) setCatalog(result);
      },
      () => {
        if (!controller.signal.aborted) setLoadError(true);
      },
    );
    return () => controller.abort();
  }, [space, transport, loadAttempt]);

  useEffect(() => {
    if (!input || !writable || !ready) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void requestSpaceTemplate({ ...input, preview: true }, controller.signal, transport).then(
        ({ path, pin }) => {
          if (!controller.signal.aborted) {
            setPath(path);
            setPin(pin);
          }
        },
        (error: unknown) => {
          if (!controller.signal.aborted) setProblem(templateProblem(error));
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [input, writable, ready, transport, previewAttempt]);

  useEffect(() => () => write.current?.abort(), []);

  function resetPreview() {
    setPath(undefined);
    setPin(undefined);
    setProblem(undefined);
  }

  function retry() {
    resetPreview();
    if (loadError || problem === 'changed') {
      setCatalog(undefined);
      setLoadError(false);
      setSelection(0);
      setValues({});
      setLoadAttempt((attempt) => attempt + 1);
    } else {
      setPreviewAttempt((attempt) => attempt + 1);
    }
  }

  async function create() {
    if (!input || !path || checking || problem || write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setSaving(true);
    try {
      const created = await requestSpaceTemplate(
        { ...input, expectedPath: path, ...(pin ? { expectedPin: pin } : {}) },
        controller.signal,
        transport,
      );
      if (!controller.signal.aborted) props.onOpen(created.path);
    } catch (error) {
      if (controller.signal.aborted) return;
      const next = templateProblem(error);
      if (next === 'changed') {
        resetPreview();
        setChanged(true);
        setPreviewAttempt((attempt) => attempt + 1);
      } else setProblem(next);
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return (
    <SpaceTemplateDialogView
      {...props}
      catalog={catalog}
      loadError={loadError}
      selection={selection}
      values={values}
      path={path}
      problem={problem}
      checking={checking}
      saving={saving}
      changed={changed}
      onRetry={retry}
      onSelect={(index) => {
        if (index === selection) return;
        resetPreview();
        setChanged(false);
        setSelection(index);
        setValues({});
      }}
      onValue={(name, value) => {
        resetPreview();
        setChanged(false);
        setValues((prior) => ({ ...prior, [name]: value }));
      }}
      onCreate={() => void create()}
    />
  );
}

function templateProblem(error: unknown): TemplateProblem {
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  if (code === 'exists' || code === 'changed' || code === 'read-only') return code;
  if (status === 400 || status === 403) return 'invalid';
  return 'retry';
}

export interface SpaceUnsavedGuardDialogProps {
  readonly open: boolean;
  readonly pageTitle: string;
  readonly mode?: 'dirty' | 'conflict' | 'missing';
  readonly saving?: boolean;
  readonly onStay: () => void;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
  readonly onSaveAsCopy?: () => void;
  readonly onRecreateHere?: () => void;
}

export function SpaceUnsavedGuardDialog({
  open,
  pageTitle,
  mode = 'dirty',
  saving,
  onStay,
  onDiscard,
  onSave,
  onSaveAsCopy,
  onRecreateHere,
}: SpaceUnsavedGuardDialogProps) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !saving && onStay()}>
      <DialogContent data-testid="space-unsaved-guard-dialog">
        <DialogHeader>
          <DialogTitle>{t('space.guard.title', 'Save changes before leaving?')}</DialogTitle>
          <DialogDescription>
            {mode === 'conflict'
              ? t('space.editor.conflictMessage', 'This page changed elsewhere. Your draft is safe.')
              : mode === 'missing'
                ? t(
                    'space.editor.missingMessage',
                    'This page was removed outside this editor. Your draft is still here.',
                  )
                : t('space.guard.description', '"{title}" has unsaved edits. Save them, discard them, or stay here.', {
                    title: pageTitle,
                  })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onStay} disabled={saving} data-testid="space-guard-stay">
            {t('space.guard.stay', 'Stay')}
          </Button>
          <Button variant="outline" onClick={onDiscard} disabled={saving} data-testid="space-guard-discard">
            {t('space.guard.discard', 'Discard')}
          </Button>
          {mode === 'conflict' ? (
            <Button
              variant="primary"
              onClick={onSaveAsCopy ?? onSave}
              disabled={saving}
              data-testid="space-guard-save-copy"
            >
              {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
            </Button>
          ) : mode === 'missing' ? (
            <>
              {onSaveAsCopy ? (
                <Button variant="outline" onClick={onSaveAsCopy} disabled={saving} data-testid="space-guard-save-copy">
                  {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
                </Button>
              ) : null}
              <Button
                variant="primary"
                onClick={onRecreateHere ?? onSave}
                disabled={saving}
                data-testid="space-guard-recreate"
              >
                {t('space.editor.recreateHere', 'Recreate here')}
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={onSave} disabled={saving} data-testid="space-guard-save">
              {saving ? t('space.editor.saving', 'Saving...') : t('space.editor.saveAndClose', 'Save & close')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface SpaceDirtyDeleteDialogProps {
  readonly open: boolean;
  readonly name: string;
  readonly busy?: boolean;
  readonly onKeepEditing: () => void;
  readonly onDiscardAndDelete: () => void;
}

export function SpaceDirtyDeleteDialog({
  open,
  name,
  busy,
  onKeepEditing,
  onDiscardAndDelete,
}: SpaceDirtyDeleteDialogProps) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onKeepEditing()}>
      <DialogContent data-testid="space-dirty-delete-dialog">
        <DialogHeader>
          <DialogTitle>
            {t('space.guard.dirtyDeleteTitle', 'Delete "{name}" with unsaved edits?', { name })}
          </DialogTitle>
          <DialogDescription>
            {t(
              'space.guard.dirtyDeleteHelp',
              'Trash and Undo only restore the last saved version. Your unsaved edits will be lost.',
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onKeepEditing} disabled={busy} data-testid="space-dirty-delete-keep">
            {t('space.guard.keepEditing', 'Keep editing')}
          </Button>
          <Button
            variant="danger"
            onClick={onDiscardAndDelete}
            disabled={busy}
            data-testid="space-dirty-delete-confirm"
          >
            {t('space.guard.discardAndDelete', 'Discard edits & delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
