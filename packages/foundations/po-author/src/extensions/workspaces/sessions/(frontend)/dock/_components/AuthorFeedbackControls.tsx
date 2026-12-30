import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { authorCanvasAlias } from '../../_lib/authorCanvasState';
import { authorCaptureContext, createAuthorCapturePacket, multiRegionCaptureProvider } from '../../_lib/authorCapture';
import type { AuthorWorkspaceDocument, AuthorDocumentAnnotationCollection } from '../../_lib/authorWorkspaceStore';
import { AuthorRegionDrafts } from './AuthorRegionDrafts';

export function AuthorFeedbackControls({
  sessionId,
  document,
  drafts,
  submitCapture,
}: {
  sessionId: string;
  document: AuthorWorkspaceDocument;
  drafts: AuthorDocumentAnnotationCollection;
  submitCapture: WebPluginSlotProps['submitCapture'];
}) {
  const t = useT();
  const [status, setStatus] = useState<string>();
  const [capturing, setCapturing] = useState(false);
  return (
    <div className="space-y-3">
      <AuthorRegionDrafts sessionId={sessionId} path={document.path} drafts={drafts} />
      {drafts.annotations.length > 0 ? (
        <Button
          className="min-h-11 min-w-11 w-full text-base"
          size="lg"
          variant="primary"
          data-testid="author-attach-capture"
          disabled={capturing || drafts.candidate !== undefined || submitCapture === undefined}
          onClick={async () => {
            if (capturing || drafts.candidate || submitCapture === undefined) return;
            setCapturing(true);
            setStatus(t('author.ui.submittingAnnotations', 'Submitting annotations…'));
            try {
              const packet = createAuthorCapturePacket(
                crypto.randomUUID(),
                Date.now(),
                document,
                drafts.annotations,
                authorCanvasAlias(sessionId, document.path),
              );
              const image = await multiRegionCaptureProvider(drafts.annotations).capture();
              await submitCapture({ ...image, context: authorCaptureContext(packet, t) });
              setStatus(
                t(
                  'author.ui.requestSubmittedYouCanKeepAnnotatingHere',
                  'Request submitted. You can keep annotating here.',
                ),
              );
            } catch (reason) {
              setStatus(reason instanceof Error ? reason.message : String(reason));
            } finally {
              setCapturing(false);
            }
          }}
        >
          {capturing
            ? t('author.ui.submitting', 'Submitting…')
            : drafts.annotations.length === 1
              ? t('author.ui.submitAnnotationsOne', 'Submit {count} annotation', { count: drafts.annotations.length })
              : t('author.ui.submitAnnotations', 'Submit {count} annotations', { count: drafts.annotations.length })}
        </Button>
      ) : null}
      {submitCapture === undefined ? (
        <output className="text-sm text-po-red">
          {t(
            'author.ui.submissionUnavailableReloadToUpdateTheApp',
            'Submission unavailable. Reload to update the app.',
          )}
        </output>
      ) : null}
      {status ? <output className="block text-sm text-po-dim">{status}</output> : null}
    </div>
  );
}
