import { t, useT, type TransientTab, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import { api } from '../../../../../../../generated/client';
import type { ImageArtifact } from '../../../../../../types/imageArtifacts';
import { authorSourceAction, promotedImageTab } from '../_lib/authorSourceAction';
import { imageFeedbackPanel } from '../_lib/imageFeedback';
import { resolveTranscriptImage } from '../_lib/sessionImagesApi';
import { ImageViewerView } from './SessionImagesView';
function pngUrl(data: string): string {
  const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}

export function imageViewerTab(
  sessionId: string,
  image: { id: string; artifact?: ImageArtifact; inlineData?: string; label?: string },
): TransientTab {
  return {
    id: `${image.inlineData === undefined ? 'image-gen-image' : 'image-gen-inline'}-${encodeURIComponent(image.id)}`,
    label: image.label ?? t('imageGen.imageNumber', 'Image {id}', { id: image.id }),
    panel: (props) => (props.sessionId === sessionId ? <SessionImageViewer {...props} image={image} /> : null),
  };
}

/** Inline bytes are a fallback only when no durable artifact exists. */
export async function transcriptImageTab(
  sessionId: string,
  toolCallId: string,
  src: string,
  label: string,
  signal: AbortSignal,
  inlineOnly = false,
  props?: WebPluginSlotProps,
): Promise<TransientTab> {
  const author = props ? authorSourceAction(props) : undefined;
  const image = await resolveTranscriptImage(sessionId, toolCallId, src, signal, t, inlineOnly);
  return author && image.artifact
    ? promotedImageTab(author, sessionId, image.id, signal, t)
    : imageViewerTab(sessionId, { ...image, label });
}
function SessionImageViewer(
  props: WebPluginSlotProps & { image: { id: string; artifact?: ImageArtifact; inlineData?: string; label?: string } },
) {
  const t = useT();
  const [artifact, setArtifact] = useState<ImageArtifact>();
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState('');
  const [state, setState] = useState<'ready' | 'loading' | 'error'>('loading');
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setArtifact(undefined);
    setSrc(undefined);
    setError('');
    setState('loading');
    void (async () => {
      if (props.sessionId === null) return;
      let data = props.image.inlineData;
      if (!data) {
        let target = props.image.artifact;
        if (!target) {
          const result = await api
            .session(props.sessionId)
            .readImage({ query: { id: props.image.id }, signal: controller.signal });
          if (!result.ok) throw new Error(result.error || t('imageGen.cannotLoad', 'This image could not be loaded.'));
          target = result.data;
        }
        if (target.sessionId !== props.sessionId)
          throw new Error(t('imageGen.otherSession', 'Image belongs to another session.'));
        controller.signal.throwIfAborted();
        setArtifact(target);
        data = target.data;
      }
      controller.signal.throwIfAborted();
      objectUrl = pngUrl(data);
      setSrc(objectUrl);
      setState('ready');
    })().catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : t('imageGen.cannotLoad', 'This image could not be loaded.'));
      setState('error');
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [props.sessionId, props.image, t]);
  const Panel = artifact ? imageFeedbackPanel(props) : undefined;
  return (
    <section data-testid="session-image-viewer" data-image-id={props.image.id} className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <ImageViewerView
          image={{
            id: props.image.id,
            label: props.image.label ?? t('imageGen.imageNumber', 'Image {id}', { id: props.image.id }),
            src,
          }}
          state={state}
          error={error}
          feedback={Panel && artifact ? <Panel {...props} target={artifact} /> : undefined}
        />
      </div>
      {props.image.inlineData ? (
        <p className="px-4 pb-4 text-sm text-po-dim">
          {t('imageGen.inlineNotSaved', 'This inline image was not saved. Original-path refinement is unavailable.')}
        </p>
      ) : null}
    </section>
  );
}
