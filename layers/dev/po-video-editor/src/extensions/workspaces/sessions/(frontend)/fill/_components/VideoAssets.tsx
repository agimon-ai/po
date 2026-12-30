import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CloseIcon,
  CommandDialog,
  CommandFooter,
  CommandGroup,
  CommandGroupLabel,
  CommandHeader,
  CommandInput,
  CommandItem,
  CommandItemLabel,
  CommandList,
  CopyButton,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FileIcon,
  Spinner,
  cn,
} from '@agimon-ai/po-web-components';
import { useEffect, useId, useState } from 'react';

import type { VideoAssetItem, VideoImportAssetResult } from '../../../../../../types/videoEditor';
import { compositionFolder, formatMegabytes } from '../_lib/videoFailure';
import { filterMediaCandidates, isCrossScopeImport } from '../_lib/videoFilter';

export interface MediaCandidate {
  source: string;
  path: string;
  name: string;
  scope: 'artifact' | 'workspace';
  size?: number;
}

export type VideoAssetImportFlowState =
  | { step: 'closed' }
  | {
      step: 'picker';
      query: string;
      artifactItems: readonly MediaCandidate[];
      workspaceItems: readonly MediaCandidate[];
      artifactError?: string;
      workspaceError?: string;
      workspaceLoading?: boolean;
    }
  | { step: 'confirm'; source: string; targetName: string; size?: number }
  | { step: 'copying'; source: string; targetName: string }
  | { step: 'conflict'; source: string; targetName: string; suggestedName?: string }
  | { step: 'lost_response'; source: string; targetName: string }
  | { step: 'error'; message: string; source?: string }
  | { step: 'receipt'; result: VideoImportAssetResult };

/** Visible outline "Copy path" button with 1.5 s "Copied" / "Copy failed" feedback (D11). */
export function CopyPathButton({ value, label, className }: { value: string; label?: string; className?: string }) {
  const t = useT();
  const [feedback, setFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (feedback === 'idle') return;
    const timer = window.setTimeout(() => setFeedback('idle'), 1_500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('copied');
    } catch {
      setFeedback('failed');
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={className}
      onClick={() => {
        void handleCopy();
      }}
    >
      {feedback === 'copied'
        ? t('videoEditor.copied', 'Copied')
        : feedback === 'failed'
          ? t('videoEditor.copyFailed', 'Copy failed')
          : (label ?? t('videoEditor.copyPath', 'Copy path'))}
    </Button>
  );
}

export interface VideoProjectBarProps {
  compositionPath: string;
  assets: readonly VideoAssetItem[];
  assetsTruncated?: boolean;
  assetsLoading?: boolean;
  assetsError?: string;
  drawerOpen: boolean;
  onToggleDrawer?: () => void;
  onOpenAddArtifact?: () => void;
  onAskPoToPlace?: (asset: Pick<VideoAssetItem, 'href' | 'name'>) => void;
  addButtonRef?: React.RefObject<HTMLButtonElement | null>;
}

/** Studio-independent project bar mounted above PanelBody. Uses outline Add artifact so Render MP4 stays the single primary CTA. */
export function VideoProjectBar(props: VideoProjectBarProps) {
  const t = useT();
  return (
    <div className="shrink-0 border-b border-po-border bg-po-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-sm">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={props.drawerOpen}
          onClick={props.onToggleDrawer}
          className={cn(props.drawerOpen ? 'bg-po-blue/15 text-po-hi' : 'text-po-dim')}
        >
          {t('videoEditor.assetsCount', 'Assets ({count})', { count: props.assets.length })}
        </Button>
        <Button ref={props.addButtonRef} type="button" variant="outline" size="sm" onClick={props.onOpenAddArtifact}>
          {t('videoEditor.addArtifact', 'Add artifact')}
        </Button>
      </div>
      {props.drawerOpen ? (
        <div className="border-t border-po-border bg-po-bg/50 px-3 py-2 text-sm">
          {props.assetsLoading ? (
            <p role="status" className="flex items-center gap-2 text-po-dim">
              <Spinner /> {t('videoEditor.loadingAssets', 'Loading project assets...')}
            </p>
          ) : props.assetsError ? (
            <p role="status" className="text-po-red">
              {props.assetsError}
            </p>
          ) : props.assets.length === 0 ? (
            <p className="text-po-dim">
              {t('videoEditor.noAssetsYet', 'No media copied into assets/ yet. Use Add artifact to copy a file here.')}
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {props.assets.map((asset) => (
                  <li key={asset.href} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-po-hover">
                    <FileIcon className="size-3.5 shrink-0 text-po-dim" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-po-hi" title={asset.href}>
                      {asset.href}
                    </span>
                    <span className="shrink-0 text-xs text-po-dim tabular-nums">
                      {t('videoEditor.sizeMb', '{mb} MB', { mb: formatMegabytes(asset.size) })}
                    </span>
                    <CopyButton text={asset.href} label={t('videoEditor.copyPath', 'Copy path')} className="h-6 w-6" />
                    {props.onAskPoToPlace ? (
                      <Button type="button" variant="ghost" size="sm" onClick={() => props.onAskPoToPlace?.(asset)}>
                        {t('videoEditor.askPoToPlace', 'Ask Po to place')}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
              {props.assetsTruncated ? (
                <p role="status" className="text-xs text-po-dim">
                  {t('videoEditor.assetsTruncated', 'Showing the 200 most recent files in assets/.')}
                </p>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

export interface VideoImportFlowProps {
  compositionPath: string;
  flow: VideoAssetImportFlowState;
  onQueryChange?: (query: string) => void;
  onSelectCandidate?: (candidate: MediaCandidate) => void;
  onConfirmImport?: (source: string, targetName: string) => void;
  onBackToPicker?: () => void;
  onClose?: () => void;
  onAskPoToPlace?: (asset: { href: string; name: string }) => void;
}

export function VideoImportFlow(props: VideoImportFlowProps) {
  const t = useT();
  const listboxId = useId();
  const [activeIndex, setActiveIndex] = useState(0);
  const { flow, compositionPath } = props;

  const filteredArtifacts =
    flow.step === 'picker'
      ? filterMediaCandidates(flow.artifactItems, flow.query, 8)
      : { items: [], total: 0, truncated: false };
  const filteredWorkspace =
    flow.step === 'picker'
      ? filterMediaCandidates(flow.workspaceItems, flow.query, 8)
      : { items: [], total: 0, truncated: false };
  const flatOptions = [...filteredArtifacts.items, ...filteredWorkspace.items];
  const clampedIndex = flatOptions.length > 0 ? Math.min(activeIndex, flatOptions.length - 1) : -1;
  const activeOptionId = clampedIndex >= 0 ? `${listboxId}-opt-${clampedIndex}` : undefined;

  useEffect(() => {
    setActiveIndex(0);
  }, [flow.step === 'picker' ? flow.query : flow.step]);

  if (flow.step === 'closed') return null;

  if (flow.step === 'picker') {
    const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (flatOptions.length === 0) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex((idx) => (idx + 1) % flatOptions.length);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex((idx) => (idx - 1 + flatOptions.length) % flatOptions.length);
      } else if (event.key === 'Enter' && clampedIndex >= 0) {
        event.preventDefault();
        const chosen = flatOptions[clampedIndex];
        if (chosen) props.onSelectCandidate?.(chosen);
      }
    };

    const hasAnyError = Boolean(flow.artifactError || flow.workspaceError);
    const showEmpty = flatOptions.length === 0 && !flow.workspaceLoading;

    return (
      <CommandDialog
        open
        title={t('videoEditor.addArtifact', 'Add artifact')}
        onOpenChange={(open) => (!open ? props.onClose?.() : undefined)}
      >
        <CommandHeader>
          <CommandInput
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-label={t('videoEditor.searchMediaArtifacts', 'Search media artifacts')}
            placeholder={t('videoEditor.searchMediaPlaceholder', 'Search session artifacts or workspace media...')}
            value={flow.query}
            onChange={(event) => props.onQueryChange?.(event.currentTarget.value)}
            onKeyDown={handleKeyDown}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('videoEditor.close', 'Close')}
            onClick={props.onClose}
          >
            <CloseIcon aria-hidden />
          </Button>
        </CommandHeader>

        {/* Status and per-source error notices sit OUTSIDE role="listbox" so listbox owns only group/option children. */}
        {hasAnyError ? (
          <div role="status" className="border-b border-po-border bg-po-red/10 px-3 py-1.5 text-xs text-po-red">
            {flow.artifactError ? <p>{flow.artifactError}</p> : null}
            {flow.workspaceError ? <p>{flow.workspaceError}</p> : null}
          </div>
        ) : null}

        {flow.workspaceLoading ? (
          <div
            role="status"
            className="flex items-center gap-2 border-b border-po-border px-3 py-1.5 text-xs text-po-dim"
          >
            <Spinner /> {t('videoEditor.searchingWorkspace', 'Searching workspace media...')}
          </div>
        ) : null}

        {showEmpty ? (
          <div role="status" className="px-4 py-6 text-center text-sm text-po-dim">
            {t('videoEditor.noMediaMatches', 'No matching image, video, or audio files found.')}
          </div>
        ) : (
          <CommandList id={listboxId} role="listbox" aria-label={t('videoEditor.mediaResults', 'Media files')}>
            {filteredArtifacts.items.length > 0 ? (
              <CommandGroup role="group" aria-label={t('videoEditor.sessionArtifacts', 'Session artifacts')}>
                <CommandGroupLabel>{t('videoEditor.sessionArtifacts', 'Session artifacts')}</CommandGroupLabel>
                {filteredArtifacts.items.map((item, idx) => {
                  const optId = `${listboxId}-opt-${idx}`;
                  const selected = idx === clampedIndex;
                  return (
                    <CommandItem
                      key={item.source}
                      id={optId}
                      role="option"
                      aria-selected={selected}
                      data-selected={selected ? 'true' : undefined}
                      onClick={() => props.onSelectCandidate?.(item)}
                    >
                      <FileIcon className="size-4 shrink-0 text-po-dim" aria-hidden />
                      <CommandItemLabel className="truncate">{item.name}</CommandItemLabel>
                      <span className="ml-auto truncate font-mono text-xs text-po-dim">{item.path}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ) : null}

            {filteredWorkspace.items.length > 0 ? (
              <CommandGroup role="group" aria-label={t('videoEditor.repository', 'Repository')}>
                <CommandGroupLabel>{t('videoEditor.repository', 'Repository')}</CommandGroupLabel>
                {filteredWorkspace.items.map((item, idx) => {
                  const globalIdx = filteredArtifacts.items.length + idx;
                  const optId = `${listboxId}-opt-${globalIdx}`;
                  const selected = globalIdx === clampedIndex;
                  return (
                    <CommandItem
                      key={item.source}
                      id={optId}
                      role="option"
                      aria-selected={selected}
                      data-selected={selected ? 'true' : undefined}
                      onClick={() => props.onSelectCandidate?.(item)}
                    >
                      <FileIcon className="size-4 shrink-0 text-po-dim" aria-hidden />
                      <CommandItemLabel className="truncate">{item.name}</CommandItemLabel>
                      <span className="ml-auto truncate font-mono text-xs text-po-dim">{item.path}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ) : null}
          </CommandList>
        )}

        <CommandFooter className="justify-between text-xs text-po-dim">
          <span>
            {t(
              'videoEditor.pickerFormatsHint',
              'PNG, JPEG, WebP, GIF, MP4, WebM, MOV, MP3, WAV, M4A, OGG (max 128 MiB)',
            )}
          </span>
          <span>{t('videoEditor.pickerCopyNote', 'Copies into assets/ without editing originals')}</span>
        </CommandFooter>
      </CommandDialog>
    );
  }

  const folder = compositionFolder(compositionPath);
  const destScope = compositionPath.startsWith('artifact:')
    ? t('videoEditor.sessionArtifacts', 'Session artifacts')
    : t('videoEditor.repository', 'Repository');

  return (
    <Dialog open onOpenChange={(open) => (!open ? props.onClose?.() : undefined)}>
      <DialogContent>
        {flow.step === 'confirm' ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">
                {t('videoEditor.confirmImportTitle', 'Copy media into project')}
              </DialogTitle>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-3 text-sm">
              <DialogDescription>
                {t(
                  'videoEditor.confirmImportDesc',
                  'The original file stays untouched. Media up to 128 MiB is copied without overwriting existing files.',
                )}
              </DialogDescription>
              <div className="rounded border border-po-border bg-po-bg p-2.5">
                <p className="text-xs text-po-dim">{t('videoEditor.sourceLabel', 'Source')}</p>
                <p className="break-all font-mono text-xs text-po-hi">{flow.source}</p>
                <p className="mt-2 text-xs text-po-dim">{t('videoEditor.destinationLabel', 'Destination')}</p>
                <p className="break-all font-mono text-xs text-po-hi">
                  {/* no-untranslated-jsx: ignore - /assets/ is a literal path segment */}
                  {folder}/assets/{flow.targetName}
                </p>
                <p className="mt-1 text-xs text-po-dim">
                  {t('videoEditor.scopeLimitMeta', '{scope} · Max 128 MiB · Original unchanged', { scope: destScope })}
                </p>
              </div>
              {isCrossScopeImport(flow.source, compositionPath) ? (
                <div
                  role="note"
                  className="rounded border border-po-yellow/40 bg-po-yellow/10 px-3 py-2 text-xs text-po-hi"
                >
                  {t(
                    'videoEditor.crossScopeWarning',
                    'Cross-scope copy: this copies a session artifact into your Repository workspace folder.',
                  )}
                </div>
              ) : null}
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
                {t('videoEditor.cancel', 'Cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => props.onConfirmImport?.(flow.source, flow.targetName)}
              >
                {t('videoEditor.copyToProject', 'Copy to project')}
              </Button>
            </DialogFooter>
          </>
        ) : flow.step === 'copying' ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">{t('videoEditor.copyingAssetTitle', 'Copying media...')}</DialogTitle>
            </DialogHeader>
            <DialogBody className="flex items-center gap-2 text-sm text-po-dim">
              <Spinner />
              <span role="status">
                {t('videoEditor.copyingAssetBody', 'Copying {name} into {folder}/assets/ ...', {
                  name: flow.targetName,
                  folder,
                })}
              </span>
            </DialogBody>
          </>
        ) : flow.step === 'conflict' ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">
                {t('videoEditor.conflictTitle', 'Asset name already exists')}
              </DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {flow.suggestedName
                  ? t(
                      'videoEditor.conflictCopyUnderNewName',
                      'assets/{name} already exists with different bytes. Copy under a new name to keep both.',
                      { name: flow.targetName },
                    )
                  : t(
                      'videoEditor.conflictExhausted',
                      'assets/{name} and all numbered copies (-2 to -50) already exist. Rename the source file or choose another asset.',
                      { name: flow.targetName },
                    )}
              </DialogDescription>
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              <Button type="button" variant="outline" size="sm" onClick={props.onBackToPicker ?? props.onClose}>
                {t('videoEditor.back', 'Back')}
              </Button>
              {flow.suggestedName ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => props.onConfirmImport?.(flow.source, flow.suggestedName!)}
                >
                  {t('videoEditor.copyAsName', 'Copy as {name}', { name: flow.suggestedName })}
                </Button>
              ) : (
                <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
                  {t('videoEditor.cancel', 'Cancel')}
                </Button>
              )}
            </DialogFooter>
          </>
        ) : flow.step === 'lost_response' ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">
                {t('videoEditor.lostResponseTitle', 'Copy response was lost')}
              </DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {t(
                  'videoEditor.lostResponseBodyWeb',
                  'The connection dropped before the host confirmed the copy. Retrying is safe: if the exact bytes already landed at assets/{name}, nothing is overwritten.',
                  { name: flow.targetName },
                )}
              </DialogDescription>
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
                {t('videoEditor.cancel', 'Cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => props.onConfirmImport?.(flow.source, flow.targetName)}
              >
                {t('videoEditor.retryCopy', 'Retry copy')}
              </Button>
            </DialogFooter>
          </>
        ) : flow.step === 'error' ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">
                {t('videoEditor.importFailedTitle', 'Could not copy media')}
              </DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>{flow.message}</DialogDescription>
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              {props.onBackToPicker ? (
                <Button type="button" variant="outline" size="sm" onClick={props.onBackToPicker}>
                  {t('videoEditor.back', 'Back')}
                </Button>
              ) : null}
              <Button type="button" variant="primary" size="sm" onClick={props.onClose}>
                {t('videoEditor.close', 'Close')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">
                {flow.result.status === 'already_present'
                  ? t('videoEditor.alreadyPresentTitle', 'Identical copy already present')
                  : flow.result.status === 'already_in_project'
                    ? t('videoEditor.alreadyInProjectTitle', 'Already in project assets')
                    : t('videoEditor.assetCopiedTitle', 'Asset copied to project')}
              </DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {flow.result.status === 'already_present'
                  ? t('videoEditor.alreadyPresentDesc', 'An identical copy is already at {href}.', {
                      href: flow.result.href,
                    })
                  : flow.result.status === 'already_in_project'
                    ? t('videoEditor.alreadyInProjectDesc', 'Use {href} directly in your composition HTML.', {
                        href: flow.result.href,
                      })
                    : t(
                        'videoEditor.assetCopiedDesc',
                        'Use this relative path in your composition HTML. Originals are unchanged.',
                      )}
              </DialogDescription>
              <div className="flex items-center justify-between gap-2 rounded border border-po-border bg-po-bg px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-po-hi">{flow.result.href}</code>
                <CopyPathButton value={flow.result.href} />
              </div>
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
                {t('videoEditor.done', 'Done')}
              </Button>
              {props.onAskPoToPlace ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => props.onAskPoToPlace?.({ href: flow.result.href, name: flow.result.name })}
                >
                  {t('videoEditor.askPoToPlace', 'Ask Po to place')}
                </Button>
              ) : null}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
