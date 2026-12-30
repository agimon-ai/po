import { useT } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import type { AuthorImageFeedbackPanelProps } from '../../../../../types/imageFeedback';
import { authorImageFeedbackDocument } from '../_lib/authorImageFeedback';
import {
  authorDocumentAnnotations,
  authorWorkspace,
  focusAuthorDocument,
  putAuthorDocument,
  releaseAuthorDocumentFocus,
  type AuthorWorkspaceDocument,
} from '../_lib/authorWorkspaceStore';
import { AuthorFeedbackControls } from '../dock/_components/AuthorFeedbackControls';
import { AuthorToolPalette } from '../dock/_components/AuthorToolPalette';
import { AuthorMediaView } from './AuthorMediaView';

/** Optional author controls for immutable session image artifacts. */
export function AuthorImageFeedbackPanel({ target, sessionId, submitCapture }: AuthorImageFeedbackPanelProps) {
  const t = useT();
  const enabled = sessionId === target.sessionId;
  const [document, setDocument] = useState<AuthorWorkspaceDocument>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    setDocument(undefined);
    setError(undefined);
    if (!enabled || sessionId === null) return;
    const controller = new AbortController();
    let generation: number | undefined;
    void authorImageFeedbackDocument(target, sessionId, controller.signal)
      .then((input) => {
        if (controller.signal.aborted) return;
        setDocument(putAuthorDocument(sessionId, input));
        generation = focusAuthorDocument(sessionId, input.path);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      controller.abort();
      if (generation !== undefined) releaseAuthorDocumentFocus(sessionId, generation);
    };
  }, [enabled, sessionId, target]);
  const drafts = useStore(authorWorkspace.store, (state) =>
    authorDocumentAnnotations(sessionId, document?.path ?? '', state),
  );
  const tool = useStore(authorWorkspace.store, (state) =>
    sessionId === null ? 'select' : (state.sessions[sessionId]?.toolsByDocument[document?.path ?? ''] ?? 'select'),
  );
  if (!enabled || sessionId === null) return null;
  if (error) return <output>{error}</output>;
  if (!document || document.imageArtifact?.id !== target.id || document.sourceSha256 !== target.sourceSha256)
    return <output>{t('author.ui.loadingImageFeedback', 'Loading image feedback…')}</output>;
  const displayedRegions = drafts.annotations.map((region, index) => ({ ordinal: index + 1, region }));
  // The Author rail owns tools and submit on wider screens, as for any Author tab; repeat them only where it is hidden.
  return (
    <section className="flex min-h-0 flex-col gap-3" data-testid="author-image-feedback">
      <p className="text-sm text-po-dim">
        {t(
          'author.ui.originalPreservedSubmitAnnotationsToRequestANewRefinement',
          'Original preserved. Submit annotations to request a new refinement.',
        )}
      </p>
      <div className="sm:hidden">
        <AuthorToolPalette sessionId={sessionId} path={document.path} kind="image" activeTool={tool} />
      </div>
      <AuthorMediaView
        sessionId={sessionId}
        document={document}
        activeTool={tool}
        displayedRegions={displayedRegions}
        pendingCandidate={drafts.candidate !== undefined}
      />
      <div className="sm:hidden">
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
