import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EditIcon,
  KebabIcon,
  TrashIcon,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { AuthorDocumentAnnotationCollection } from '../../_lib/authorWorkspaceStore';
import {
  AUTHOR_REGION_LIMIT,
  commitAuthorRegion,
  removeAuthorRegion,
  seekAuthorVideo,
  setAuthorCandidateText,
  setAuthorRegionCandidate,
  updateAuthorRegionComment,
} from '../../_lib/authorWorkspaceStore';

/** The rendered element a live HTML mark captured, as `<tag> last > two` segments. Evidence only. */
function elementLabel(anchor: AuthorDocumentAnnotationCollection['annotations'][number]['anchor']): string | undefined {
  const element = 'element' in anchor ? anchor.element : undefined;
  if (element === undefined) return undefined;
  return `<${element.tag}> ${element.selector.split(' > ').slice(-2).join(' > ')}`;
}

export function AuthorRegionDrafts({
  sessionId,
  path,
  drafts,
}: {
  sessionId: string;
  path: string;
  drafts: AuthorDocumentAnnotationCollection;
}) {
  const t = useT();
  const [error, setError] = useState<string>();
  // One unsent annotation's comment open for a typo fix, without deleting and re-marking it.
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  // Tracks an inline-edit start from the actions menu so Radix does not steal focus back to the trigger on close.
  const [focusingEdit] = useState<{ id: string | undefined }>({ id: undefined });
  const saveEdit = () => {
    if (editing === undefined || editing.text.trim() === '') return;
    updateAuthorRegionComment(sessionId, path, editing.id, editing.text);
    setEditing(undefined);
  };
  const atLimit = drafts.annotations.length >= AUTHOR_REGION_LIMIT;
  const add = () => {
    try {
      commitAuthorRegion(sessionId, path, drafts.candidateText);
      setError(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const discard = () => {
    setAuthorRegionCandidate(sessionId, path, undefined);
    setAuthorCandidateText(sessionId, path, '');
    setError(undefined);
  };
  if (!drafts.candidate && drafts.annotations.length === 0) return null;
  const candidateKind =
    drafts.candidate?.mode === 'point' ? t('author.ui.point', 'point') : t('author.ui.regionLower', 'region');
  const candidateElement = drafts.candidate ? elementLabel(drafts.candidate.anchor) : undefined;
  return (
    <section className="space-y-2" data-testid="author-region-drafts">
      {drafts.candidate ? (
        <>
          <h3 className="text-base font-semibold text-po-hi">
            {t('author.ui.current', 'Current')} {candidateKind}
          </h3>
          <p className="text-base text-po-dim sm:text-sm">
            {t('author.ui.keepCandidate', 'Add feedback to keep this {kind} as an unsent annotation.', {
              kind: candidateKind,
            })}
          </p>
          {drafts.candidate.thumbnailUrl || candidateElement ? (
            <div className="flex items-start gap-2">
              {drafts.candidate.thumbnailUrl ? (
                <img
                  src={drafts.candidate.thumbnailUrl}
                  alt={t('author.ui.capturedFrameForThisMark', 'Captured frame for this mark')}
                  className="h-11 w-16 shrink-0 rounded-sm border border-po-border-soft object-cover"
                />
              ) : null}
              {candidateElement ? (
                <code className="min-w-0 flex-1 truncate py-0.5 font-mono text-sm text-po-dim" title={candidateElement}>
                  {candidateElement}
                </code>
              ) : null}
            </div>
          ) : null}
          {drafts.candidate.quote ? (
            <blockquote className="line-clamp-3 border-l-2 border-po-edge-magenta pl-2 text-base text-po-text sm:text-sm">
              {drafts.candidate.quote}
            </blockquote>
          ) : null}
          {drafts.candidate.anchor.kind === 'video-time-rect' || drafts.candidate.anchor.kind === 'video-time-point' ? (
            <p className="text-base text-po-dim sm:text-sm">
              {t('author.ui.frameAtSeconds', 'Frame at {seconds}s', {
                seconds: drafts.candidate.anchor.timeSeconds.toFixed(3),
              })}
            </p>
          ) : null}
          <textarea
            aria-label={t('author.ui.annotationComment', 'Annotation comment')}
            // The mark was just made; typing follows without crossing the screen.
            autoFocus
            value={drafts.candidateText}
            onChange={(event) => setAuthorCandidateText(sessionId, path, event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                add();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                discard();
              }
            }}
            placeholder={t('author.ui.whatShouldChangeHere', 'What should change here?')}
            rows={3}
            className="min-h-24 w-full resize-y rounded-md border border-po-border-soft bg-po-panel p-3 text-lg leading-normal text-po-text placeholder:text-po-dim focus:border-po-green focus:outline-none sm:text-base"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              className="min-h-11 min-w-11 text-base [@media(pointer:fine)]:min-h-8 sm:text-sm"
              variant="outline"
              onClick={add}
              disabled={!drafts.candidate || !drafts.candidateText.trim() || atLimit}
            >
              {t('author.ui.addAnnotation', 'Add annotation')}
            </Button>
            <Button
              variant="ghost"
              className="min-h-11 min-w-11 text-base [@media(pointer:fine)]:min-h-8 sm:text-sm"
              onClick={discard}
            >
              {t('author.ui.discardAnnotation', 'Discard annotation')}
            </Button>
          </div>
          {atLimit ? (
            <p className="text-base text-po-dim sm:text-sm">
              {t('author.ui.sendTheseFirst', 'Send these {count} first, then add more.', {
                count: AUTHOR_REGION_LIMIT,
              })}
            </p>
          ) : null}
        </>
      ) : null}
      {error ? <output className="block text-base text-po-red">{error}</output> : null}
      {drafts.annotations.length > 0 ? (
        <h3 className="text-sm text-po-dim">
          {t('author.ui.unsentAnnotations', 'Unsent annotations ({count})', { count: drafts.annotations.length })}
        </h3>
      ) : null}
      <ol className="space-y-2">
        {drafts.annotations.map((region, index) => (
          <li
            key={region.id}
            className="flex flex-col overflow-hidden rounded-md border border-po-border-soft bg-po-panel text-base leading-normal text-po-text"
          >
            <div className="space-y-1.5 px-3 py-2.5">
              <div className="min-w-0 break-words whitespace-pre-wrap">
                <span className="sr-only">({index + 1}) </span>
                {editing?.id === region.id ? (
                  <textarea
                    aria-label={t('author.ui.editAnnotation', 'Edit annotation {number}', { number: index + 1 })}
                    autoFocus
                    value={editing.text}
                    onChange={(event) => setEditing({ id: region.id, text: event.target.value })}
                    onBlur={saveEdit}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        saveEdit();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        setEditing(undefined);
                      }
                    }}
                    rows={3}
                    className="w-full resize-y rounded-md border border-po-border-soft bg-po-bg p-2 text-base leading-normal text-po-text focus:border-po-green focus:outline-none"
                  />
                ) : (
                  region.comment
                )}
              </div>
              {region.quote ? (
                <span className="line-clamp-2 block text-sm text-po-dim">{`“${region.quote}”`}</span>
              ) : null}
              {elementLabel(region.anchor) ? (
                <code className="block truncate font-mono text-sm text-po-dim" title={elementLabel(region.anchor)}>
                  {elementLabel(region.anchor)}
                </code>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-po-border-soft px-3 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-po-magenta px-1 text-sm font-semibold text-po-rail"
                >
                  {index + 1}
                </span>
                {region.anchor.kind === 'video-time-rect' || region.anchor.kind === 'video-time-point' ? (
                  <Button
                    variant="outline"
                    className="min-h-11 min-w-11 text-base [@media(pointer:fine)]:min-h-8 sm:text-sm"
                    disabled={drafts.candidate !== undefined}
                    onClick={() => {
                      if (region.anchor.kind === 'video-time-rect' || region.anchor.kind === 'video-time-point') {
                        seekAuthorVideo(sessionId, path, region.anchor.timeSeconds);
                      }
                    }}
                  >
                    {t('author.ui.timestampGoTo', 'Go to {seconds}s', {
                      seconds: region.anchor.timeSeconds.toFixed(3),
                    })}
                  </Button>
                ) : !region.quote ? (
                  <span className="truncate text-sm text-po-dim">
                    {region.mode === 'point' ? t('author.ui.pointTitle', 'Point') : t('author.ui.region', 'Region')}
                  </span>
                ) : null}
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    className="min-h-11 min-w-11 shrink-0 text-base [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8 sm:text-sm"
                    variant="ghost"
                    aria-label={t('author.ui.annotationActions', 'Annotation {number} actions', { number: index + 1 })}
                  >
                    <KebabIcon aria-hidden="true" className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  onCloseAutoFocus={(event) => {
                    if (focusingEdit.id === region.id) {
                      focusingEdit.id = undefined;
                      event.preventDefault();
                    }
                  }}
                >
                  {editing?.id === region.id ? null : (
                    <DropdownMenuItem
                      aria-label={t('author.ui.editAnnotation', 'Edit annotation {number}', { number: index + 1 })}
                      onSelect={() => {
                        focusingEdit.id = region.id;
                        setEditing({ id: region.id, text: region.comment });
                      }}
                    >
                      <EditIcon aria-hidden="true" className="size-4" />
                      {t('author.ui.editAction', 'Edit')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    variant="destructive"
                    aria-label={t('author.ui.removeAnnotation', 'Remove annotation {number}', { number: index + 1 })}
                    onSelect={() => removeAuthorRegion(sessionId, path, region.id)}
                  >
                    <TrashIcon aria-hidden="true" className="size-4" />
                    {t('author.ui.delete', 'Delete')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
