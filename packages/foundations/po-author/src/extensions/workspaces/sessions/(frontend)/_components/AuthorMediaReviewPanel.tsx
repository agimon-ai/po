import { useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { AlertIcon, Button, EditIcon, type MarkdownMediaReviewPanelProps, Spinner } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import { authorMarkdownMediaDocument } from '../_lib/authorMarkdownMedia';
import {
  authorDocumentAnnotations,
  authorDocumentKey,
  authorWorkspace,
  focusAuthorDocument,
  putAuthorDocument,
  releaseAuthorDocumentFocus,
} from '../_lib/authorWorkspaceStore';
import { AuthorFeedbackControls } from '../dock/_components/AuthorFeedbackControls';
import { AuthorMediaView } from './AuthorMediaView';

/**
 * The preview's footer action: turns the opened picture into an in-memory Author
 * image, then opens it in its own tab. The preview itself only pans and zooms.
 */
export function AuthorMediaReviewPanel(props: MarkdownMediaReviewPanelProps) {
  const t = useT();
  const { media, sessionId, openTransientTab } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (sessionId === null) return null;
  return (
    <>
      {error ? (
        <output role="alert" title={error} className="flex min-w-0 items-center gap-1.5 text-sm text-po-red">
          <AlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">
            {t('author.ui.couldnTOpenInAuthor', "Couldn't open in Author:")} {error}
          </span>
        </output>
      ) : null}
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        aria-busy={busy}
        aria-label={t('author.ui.openNamed', 'Open {name} in Author', { name: media.title })}
        className="shrink-0 gap-1.5 focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none [@media(hover:none)]:min-h-11"
        onClick={() => {
          setBusy(true);
          setError(undefined);
          // The picture is read now: the preview's blob URL may be revoked once it closes.
          void authorMarkdownMediaDocument(media, new AbortController().signal)
            .then((input) => {
              putAuthorDocument(sessionId, input);
              props.onClose();
              openTransientTab(authorMediaTab(input.path, media.title));
            })
            .catch((reason: unknown) => {
              setError(reason instanceof Error ? reason.message : String(reason));
              setBusy(false);
            });
        }}
      >
        {busy ? (
          <Spinner label={t('author.ui.openingInAuthor', 'Opening in Author')} className="size-3.5" />
        ) : (
          <EditIcon aria-hidden className="size-3.5" />
        )}
        {busy ? t('author.ui.mediaOpening', 'Opening…') : t('author.ui.openInAuthor', 'Open in Author')}
      </Button>
    </>
  );
}

/** A tab for a picture already held in the Author store, keyed by its content path. */
function authorMediaTab(path: string, title: string): TransientTab {
  return {
    id: `author-media-${path}`,
    label: title,
    panel: (props) => <AuthorMediaTabPanel {...props} path={path} />,
  };
}

/** The image canvas. Annotation tools live in the Author dock. */
function AuthorMediaTabPanel({ sessionId, submitCapture, path }: WebPluginSlotProps & { path: string }) {
  const t = useT();
  const document = useStore(authorWorkspace.store, (state) =>
    sessionId === null ? undefined : state.documents[authorDocumentKey(sessionId, path)],
  );
  useEffect(() => {
    if (sessionId === null) return;
    const generation = focusAuthorDocument(sessionId, path);
    return () => releaseAuthorDocumentFocus(sessionId, generation);
  }, [path, sessionId]);
  const drafts = useStore(authorWorkspace.store, (state) => authorDocumentAnnotations(sessionId, path, state));
  const tool = useStore(authorWorkspace.store, (state) =>
    sessionId === null ? 'select' : (state.sessions[sessionId]?.toolsByDocument[path] ?? 'select'),
  );
  if (sessionId === null)
    return (
      <output className="p-4 text-po-dim">
        {t('author.ui.openASessionToReviewThisPicture', 'Open a session to review this picture.')}
      </output>
    );
  // ponytail: the picture lives only in memory, so a reloaded page shows this; reopen it from the preview.
  if (!document)
    return (
      <output className="p-4 text-po-dim">
        {t('author.ui.thisPictureIsNoLongerLoadedOpenItAgain', 'This picture is no longer loaded. Open it again.')}
      </output>
    );
  const displayedRegions = drafts.annotations.map((region, index) => ({ ordinal: index + 1, region }));
  return (
    <section data-testid="author-media-review" className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col">
        <AuthorMediaView
          sessionId={sessionId}
          document={document}
          activeTool={tool}
          displayedRegions={displayedRegions}
          pendingCandidate={drafts.candidate !== undefined}
        />
      </div>
      <div className="max-h-56 shrink-0 overflow-y-auto border-t border-po-border bg-po-bg p-3 sm:hidden">
        <AuthorFeedbackControls
          sessionId={sessionId}
          document={document}
          drafts={drafts}
          submitCapture={submitCapture}
        />
      </div>
    </section>
  );
}
