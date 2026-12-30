import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  ArrowLeftIcon,
  Button,
  CodeEditor,
  CopyButton,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  KebabIcon,
  LoadingState,
  Markdown,
  StatusBadge,
  type CodeEditorController,
} from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState } from 'react';

import { hasLocalDraftChanges, type SpacePageDraftEntry } from '../_lib/spacePageDraft';
import { isReservedRootWorkflowPage, pageTitleFromPath } from '../_lib/spacePages';
import { spaceReference } from '../_lib/spaceView';

export type SpaceEditorMode = 'edit' | 'preview' | 'split';

export interface SpacePageEditorProps {
  readonly space: string;
  readonly spaceLabel?: string;
  readonly path: string;
  readonly draft?: SpacePageDraftEntry;
  readonly mode: SpaceEditorMode;
  readonly onModeChange: (mode: SpaceEditorMode) => void;
  readonly canWrite: boolean;
  readonly canDelete: boolean;
  readonly canMoveOut: boolean;
  readonly hasChildFolder: boolean;
  readonly autoFocusEditor?: boolean;
  readonly recoveryBusy?: boolean;
  readonly onBack?: () => void;
  readonly onBackToSpace?: () => void;
  readonly onChangeText: (next: string) => void;
  readonly onSave: () => void;
  readonly onReloadLatest: () => void;
  readonly onKeepMine: () => void;
  readonly onSaveAsCopy: () => void;
  readonly onRecreateHere: () => void;
  readonly onDiscard: () => void;
  readonly onRetryLoad: () => void;
  readonly onRetryAccess?: () => void;
  readonly onAddSubpage?: () => void;
  readonly onOpenInSession?: () => void;
  readonly onRenameItem?: () => void;
  readonly onMoveItem?: () => void;
  readonly onDownloadItem?: () => void;
  readonly onDeleteItem?: () => void;
  readonly loadImage?: (imagePath: string) => Promise<{ url: string; dispose: () => void; path?: string }>;
}

type ConflictConfirmAction = 'replace' | 'discard' | null;

export function SpacePageEditor({
  space,
  spaceLabel,
  path,
  draft,
  mode,
  onModeChange,
  canWrite,
  canDelete,
  canMoveOut,
  hasChildFolder,
  autoFocusEditor,
  recoveryBusy = false,
  onBack,
  onBackToSpace,
  onChangeText,
  onSave,
  onReloadLatest,
  onKeepMine,
  onSaveAsCopy,
  onRecreateHere,
  onDiscard,
  onRetryLoad,
  onRetryAccess,
  onAddSubpage,
  onOpenInSession,
  onRenameItem,
  onMoveItem,
  onDownloadItem,
  onDeleteItem,
  loadImage,
}: SpacePageEditorProps) {
  const t = useT();
  const [conflictConfirm, setConflictConfirm] = useState<ConflictConfirmAction>(null);
  const [failedReference, setFailedReference] = useState<string>();
  const [prevPath, setPrevPath] = useState(path);
  if (prevPath !== path) {
    setPrevPath(path);
    setConflictConfirm(null);
  }

  const status = draft?.status ?? 'loading';
  const failedOp = draft?.failedOp;
  const dirtyChanges = hasLocalDraftChanges(draft);
  const isCleanMissing = status === 'missing' && !dirtyChanges;
  const isDirtyMissing = status === 'missing' && dirtyChanges;
  const isUnverifiedLoadError =
    status === 'error' && failedOp === 'load' && !draft?.baseSha256 && !draft?.readOnlyReason;
  const isSaveError = status === 'error' && failedOp === 'save';

  const readOnly =
    !canWrite ||
    Boolean(draft?.readOnlyReason) ||
    status === 'loading' ||
    status === 'denied' ||
    status === 'read_only' ||
    isCleanMissing ||
    isUnverifiedLoadError;

  const canToggleEdit = !readOnly && status !== 'conflict' && !isDirtyMissing;
  const canSave = !readOnly && !recoveryBusy && (status === 'dirty' || (status === 'error' && failedOp === 'save'));
  const showToolbarSave = (canSave || status === 'saving') && !isSaveError;
  const canAddSub = canWrite && !isReservedRootWorkflowPage(path) && Boolean(onAddSubpage);
  const pageTitle = pageTitleFromPath(path);
  const reference = `@${spaceReference(space, path)}`;

  const editorControllerRef = useCallback(
    (controller: CodeEditorController | null) => {
      if (controller && autoFocusEditor && mode !== 'preview' && !readOnly) {
        controller.focus();
      }
    },
    [autoFocusEditor, mode, readOnly],
  );

  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (canSave) onSave();
      }
    };
    container.addEventListener('keydown', onKeyDown);
    return () => container.removeEventListener('keydown', onKeyDown);
  }, [canSave, onSave]);

  const handleCopyReference = async () => {
    setFailedReference(undefined);
    try {
      await navigator.clipboard.writeText(reference);
    } catch {
      setFailedReference(reference);
    }
  };

  const statusBadge = (() => {
    if (draft?.readOnlyReason || status === 'read_only' || (!canWrite && status === 'clean')) {
      return { tone: 'neutral' as const, label: t('space.editor.statusReadOnly', 'Read-only') };
    }
    if (status === 'denied') {
      return { tone: 'neutral' as const, label: t('space.editor.statusDenied', 'Access denied') };
    }
    if (status === 'saving') {
      return { tone: 'running' as const, label: t('space.editor.statusSaving', 'Saving...') };
    }
    if (status === 'dirty') {
      return { tone: 'running' as const, label: t('space.editor.statusUnsaved', 'Unsaved') };
    }
    if (status === 'conflict') {
      return { tone: 'running' as const, label: t('space.editor.statusConflict', 'Conflict') };
    }
    if (status === 'missing') {
      return { tone: 'neutral' as const, label: t('space.editor.statusMissing', 'Missing') };
    }
    if (status === 'error') {
      return {
        tone: 'error' as const,
        label:
          failedOp === 'load'
            ? t('space.editor.statusLoadError', 'Load error')
            : t('space.editor.statusError', 'Save error'),
      };
    }
    if (status === 'loading') {
      return { tone: 'neutral' as const, label: t('space.editor.statusLoading', 'Loading...') };
    }
    return { tone: 'ok' as const, label: t('space.editor.statusSaved', 'Saved') };
  })();

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-po-bg"
      ref={containerRef}
      data-testid="space-page-editor"
    >
      {/* Top document toolbar: <= 4 interactive controls at every viewport */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-po-border-soft px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {onBack ? (
            <Button
              variant="ghost"
              size="sm"
              className="gap-1 px-2 sm:hidden"
              aria-label={t('space.ui.backToPages', 'Back to pages')}
              data-testid="space-back-to-pages"
              onClick={onBack}
            >
              <ArrowLeftIcon aria-hidden className="size-3.5" />
              <span>{t('space.pages.treeLabel', 'Pages')}</span>
            </Button>
          ) : null}
          <span className="truncate text-sm font-medium text-po-hi sm:hidden">{pageTitle}</span>

          <div className="hidden min-w-0 items-center gap-1.5 sm:flex">
            <span
              className="truncate font-mono text-xs text-po-dim"
              title={reference}
              data-testid="space-page-reference"
            >
              {reference}
            </span>
            <CopyButton text={reference} />
          </div>

          <StatusBadge tone={statusBadge.tone} data-testid="space-editor-status">
            {statusBadge.label}
          </StatusBadge>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {canToggleEdit ? (
            <Button
              variant="outline"
              size="sm"
              data-testid={mode === 'preview' ? 'space-mode-edit' : 'space-mode-preview'}
              onClick={() => onModeChange(mode === 'preview' ? 'edit' : 'preview')}
            >
              {mode === 'preview' ? t('space.editor.modeEdit', 'Edit') : t('space.editor.modePreview', 'Preview')}
            </Button>
          ) : null}

          {showToolbarSave ? (
            <Button
              variant="primary"
              size="sm"
              disabled={!canSave}
              aria-keyshortcuts="Meta+S Control+S"
              data-testid="space-save-btn"
              onClick={onSave}
            >
              {status === 'saving' ? t('space.editor.statusSaving', 'Saving...') : t('space.editor.save', 'Save')}
            </Button>
          ) : null}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('space.ui.moreActions', 'More actions')}
                data-testid="space-page-more"
              >
                <KebabIcon aria-hidden className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem className="sm:hidden" onSelect={() => void handleCopyReference()}>
                {t('space.ui.copyReference', 'Copy reference')}
              </DropdownMenuItem>
              {canToggleEdit ? (
                <DropdownMenuCheckboxItem
                  className="hidden lg:flex"
                  checked={mode === 'split'}
                  data-testid="space-mode-split"
                  onCheckedChange={(checked) => onModeChange(checked ? 'split' : 'edit')}
                >
                  {t('space.editor.sideBySidePreview', 'Side-by-side preview')}
                </DropdownMenuCheckboxItem>
              ) : null}
              {onOpenInSession ? (
                <DropdownMenuItem onSelect={onOpenInSession}>
                  {t('space.ui.openInSession', 'Open in session')}
                </DropdownMenuItem>
              ) : null}
              {canAddSub ? (
                <DropdownMenuItem onSelect={onAddSubpage}>
                  {t('space.pages.addSubpageMenu', 'Add subpage')}
                </DropdownMenuItem>
              ) : null}
              {canWrite && onRenameItem ? (
                <DropdownMenuItem
                  disabled={hasChildFolder}
                  title={
                    hasChildFolder
                      ? t('space.pages.renameParentHint', 'Pages with subpages are renamed in Files view.')
                      : undefined
                  }
                  onSelect={onRenameItem}
                >
                  {t('space.ui.rename', 'Rename')}
                </DropdownMenuItem>
              ) : null}
              {canMoveOut && onMoveItem ? (
                <DropdownMenuItem disabled={hasChildFolder} onSelect={onMoveItem}>
                  {hasChildFolder
                    ? t('space.pages.moveInFiles', 'Move in Files (has subpages)')
                    : t('space.ui.moveTo', 'Move to...')}
                </DropdownMenuItem>
              ) : null}
              {onDownloadItem ? (
                <DropdownMenuItem onSelect={onDownloadItem}>{t('space.ui.download', 'Download')}</DropdownMenuItem>
              ) : null}
              {canDelete && onDeleteItem ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={onDeleteItem} className="text-po-red">
                    {t('space.ui.delete', 'Delete')}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {failedReference === reference ? (
        <output className="block break-all px-4 py-2 text-xs text-po-hi">
          {t('space.ui.copyFailed', "Couldn't copy")}: <span className="select-all font-mono">{reference}</span>
        </output>
      ) : null}
      {/* Amber conflict banner */}
      {status === 'conflict' ? (
        <div
          role="alert"
          data-testid="space-conflict-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-po-edge-yellow bg-po-tint-yellow px-4 py-2.5 text-xs text-po-hi"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertIcon aria-hidden className="size-4 shrink-0 text-po-yellow" />
            <span>{t('space.editor.conflictMessage', 'This page changed elsewhere. Your draft is safe.')}</span>
          </div>

          {conflictConfirm ? (
            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="ghost" size="sm" disabled={recoveryBusy} onClick={() => setConflictConfirm(null)}>
                {t('space.ui.cancel', 'Cancel')}
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={recoveryBusy}
                data-testid={
                  conflictConfirm === 'replace' ? 'space-conflict-confirm-replace' : 'space-conflict-confirm-discard'
                }
                onClick={() => {
                  const action = conflictConfirm;
                  setConflictConfirm(null);
                  if (action === 'replace') onKeepMine();
                  else onReloadLatest();
                }}
              >
                {conflictConfirm === 'replace'
                  ? t('space.editor.replaceSavedVersion', 'Replace saved version')
                  : t('space.editor.discardAndReload', 'Discard & reload')}
              </Button>
            </div>
          ) : (
            <>
              {/* Desktop conflict actions */}
              <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={recoveryBusy}
                  onClick={onSaveAsCopy}
                  data-testid="space-conflict-save-copy"
                >
                  {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={recoveryBusy}
                  onClick={() => setConflictConfirm('replace')}
                  data-testid="space-conflict-keep-mine"
                >
                  {t('space.editor.replaceSavedVersion', 'Replace saved version')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={recoveryBusy}
                  onClick={() => setConflictConfirm('discard')}
                  data-testid="space-conflict-reload"
                >
                  {t('space.editor.discardAndReload', 'Discard & reload')}
                </Button>
              </div>

              {/* Narrow conflict actions: 2 non-wrapping buttons */}
              <div className="flex shrink-0 items-center gap-1.5 sm:hidden">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={recoveryBusy}
                  onClick={onSaveAsCopy}
                  data-testid="space-conflict-save-copy-narrow"
                >
                  {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={recoveryBusy}
                      data-testid="space-conflict-other-options"
                    >
                      {t('space.editor.otherOptions', 'Other options')}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setConflictConfirm('replace')} className="text-po-red">
                      {t('space.editor.replaceSavedVersion', 'Replace saved version')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setConflictConfirm('discard')} className="text-po-red">
                      {t('space.editor.discardAndReload', 'Discard & reload')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </>
          )}
        </div>
      ) : null}

      {/* Neutral dirty-missing banner */}
      {isDirtyMissing ? (
        <div
          role="alert"
          data-testid="space-missing-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-po-border-soft bg-po-panel px-4 py-2.5 text-xs text-po-hi"
        >
          <span>
            {t('space.editor.missingMessage', 'This page was removed outside this editor. Your draft is still here.')}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {canWrite ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={recoveryBusy}
                  onClick={onRecreateHere}
                  data-testid="space-missing-recreate"
                >
                  {t('space.editor.recreateHere', 'Recreate here')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={recoveryBusy}
                  onClick={onSaveAsCopy}
                  data-testid="space-missing-save-copy"
                >
                  {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
                </Button>
              </>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              disabled={recoveryBusy}
              onClick={onDiscard}
              data-testid="space-missing-discard"
            >
              {t('space.editor.discard', 'Discard')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Neutral read-only or denied dirty draft banner */}
      {status === 'read_only' || status === 'denied' ? (
        <div
          role="alert"
          data-testid={status === 'read_only' ? 'space-readonly-banner' : 'space-denied-banner'}
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-po-border-soft bg-po-panel px-4 py-2.5 text-xs text-po-hi"
        >
          <span>
            {status === 'read_only'
              ? t(
                  'space.editor.readOnlyNotice',
                  'This space is read-only. Your local draft is still here so you can copy it or try again.',
                )
              : t(
                  'space.editor.deniedDraftNotice',
                  'You no longer have access to this space. Your local draft is still here so you can copy it or try again.',
                )}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <CopyButton text={draft?.text ?? ''} />
            <Button
              variant="outline"
              size="sm"
              disabled={recoveryBusy}
              onClick={onRetryAccess ?? onRetryLoad}
              data-testid="space-access-retry"
            >
              {t('space.ui.tryAgain', 'Try again')}
            </Button>
            {dirtyChanges ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={recoveryBusy}
                onClick={onDiscard}
                data-testid="space-access-discard"
              >
                {t('space.editor.discard', 'Discard')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Red save-error banner (sole primary Try again; toolbar Save hidden) */}
      {isSaveError ? (
        <div
          role="alert"
          data-testid="space-editor-error-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-po-edge-red bg-po-tint-red px-4 py-2.5 text-xs text-po-hi"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertIcon aria-hidden className="size-4 shrink-0 text-po-red" />
            <span>{t('space.editor.saveErrorNotice', "Couldn't save your changes. Your draft is still here.")}</span>
          </div>
          <Button variant="primary" size="sm" disabled={recoveryBusy} onClick={onSave} data-testid="space-save-retry">
            {t('space.ui.tryAgain', 'Try again')}
          </Button>
        </div>
      ) : null}

      {/* Non-editable file notice (too_large / invalid_utf8) */}
      {draft?.readOnlyReason ? (
        <output
          data-testid="space-editor-readonly-reason"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-po-border-soft bg-po-panel px-4 py-2 text-xs text-po-dim"
        >
          <span>{draft.readOnlyReason}</span>
        </output>
      ) : null}

      {/* Main editor / preview / problem body */}
      {status === 'loading' ? (
        <div className="flex flex-1 items-center justify-center">
          <LoadingState label={t('space.editor.loadingPage', 'Loading page...')} />
        </div>
      ) : isCleanMissing ? (
        <div className="flex flex-1 items-center justify-center p-6" data-testid="space-missing-clean">
          <EmptyState
            title={pageTitle}
            description={t('space.ui.missingHelp', 'Po could not find {name}. It may have been moved or renamed.', {
              name: pageTitle,
            })}
            secondaryAction={
              (onBackToSpace ?? onBack)
                ? {
                    label: t('space.ui.backToSpace', 'Back to {space}', { space: spaceLabel ?? space }),
                    onAction: onBackToSpace ?? onBack!,
                  }
                : undefined
            }
          />
        </div>
      ) : isUnverifiedLoadError ? (
        <div className="flex flex-1 items-center justify-center p-6" data-testid="space-load-error">
          <EmptyState
            tone="error"
            title={t('space.editor.loadErrorTitle', "Couldn't load this page")}
            description={t('space.editor.loadErrorHelp', 'Check the connection, then try again.')}
            action={{
              label: t('space.ui.tryAgain', 'Try again'),
              onAction: onRetryLoad,
            }}
          />
        </div>
      ) : mode === 'preview' ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6" data-testid="space-page-preview">
          <div className="mx-auto max-w-3xl">
            <Markdown text={draft?.text ?? ''} loadImage={loadImage} />
          </div>
        </div>
      ) : mode === 'split' ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-po-border-soft lg:border-r">
            <CodeEditor
              value={draft?.text ?? ''}
              path={path}
              readOnly={readOnly}
              lineWrapping
              controllerRef={editorControllerRef}
              onChange={onChangeText}
              className="min-h-0 flex-1"
              data-testid="space-code-editor"
            />
          </div>
          <div
            className="hidden min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-6 py-6 lg:flex"
            data-testid="space-page-preview"
          >
            <div className="mx-auto w-full max-w-2xl">
              <Markdown text={draft?.text ?? ''} loadImage={loadImage} />
            </div>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <CodeEditor
            value={draft?.text ?? ''}
            path={path}
            readOnly={readOnly}
            lineWrapping
            controllerRef={editorControllerRef}
            onChange={onChangeText}
            className="min-h-0 flex-1"
            data-testid="space-code-editor"
          />
        </div>
      )}
    </div>
  );
}
