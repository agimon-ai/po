import { useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Button,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  PathText,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import { imagegenToolView } from '../_lib/imagegenToolView';
import { transcriptImageTab } from './SessionImages';

export function ImagegenToolMessage(props: ToolMessageRenderProps) {
  const { result, output, running, isError } = props;
  const t = useT();
  const view = imagegenToolView(props);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const request = useRef<AbortController | undefined>(undefined);
  const onFileLink = (path: string) => {
    const tab = props.fileTabFor(path);
    return tab && (() => props.openTransientTab(tab));
  };
  useEffect(() => {
    setOpening(false);
    setOpenError('');
    return () => request.current?.abort();
  }, [props.sessionId, props.toolCallId]);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable defaultExpanded>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - tool identifier */}
          <MessageItemHeader title="imagegen">
            <span data-testid="tool-call-imagegen" className="min-w-0 flex-1 truncate text-po-text">
              {view.prompt}
            </span>
            <span className="shrink-0 text-po-faint">
              {view.editing ? t('imageGen.edit', 'edit') : t('imageGen.generate', 'generate')}
            </span>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody data-testid="tool-result-imagegen" className="flex flex-col gap-2">
              {running ? (
                <MessageItemStatus tone="running">{t('imageGen.creating', 'creating image')}</MessageItemStatus>
              ) : null}
              {isError ? <MessageItemStatus tone="error">{t('imageGen.failed', 'failed')}</MessageItemStatus> : null}
              {!isError && view.src ? (
                <button
                  type="button"
                  aria-label={t('imageGen.open', 'Open {name}', {
                    name: view.prompt || t('imageGen.generated', 'Generated image'),
                  })}
                  disabled={opening || props.sessionId === null}
                  className="max-w-full self-start rounded-md focus-visible:outline-2 focus-visible:outline-po-selected"
                  onClick={async () => {
                    if (props.sessionId === null || !view.src || opening) return;
                    const controller = new AbortController();
                    request.current?.abort();
                    request.current = controller;
                    setOpening(true);
                    setOpenError('');
                    try {
                      const tab = await transcriptImageTab(
                        props.sessionId,
                        props.toolCallId,
                        view.src,
                        view.prompt || t('imageGen.generated', 'Generated image'),
                        controller.signal,
                        view.inlineOnly,
                        props,
                      );
                      if (!controller.signal.aborted) props.openTransientTab(tab);
                    } catch (reason) {
                      if (!controller.signal.aborted)
                        setOpenError(
                          t('imageGen.openError', '{reason} Click the image to retry.', {
                            reason:
                              reason instanceof Error
                                ? reason.message
                                : t('imageGen.cannotOpen', 'This image could not be opened.'),
                          }),
                        );
                    } finally {
                      if (!controller.signal.aborted) setOpening(false);
                    }
                  }}
                >
                  <img
                    src={view.src}
                    alt={view.prompt || t('imageGen.generated', 'Generated image')}
                    className="max-h-96 max-w-full rounded-md object-contain"
                  />
                </button>
              ) : null}
              {openError ? (
                <p role="alert" className="text-sm text-po-red">
                  {openError}
                </p>
              ) : null}
              {view.inputImages.length > 0 ? (
                <section aria-label={t('imageGen.inputs', 'Input images')} className="flex flex-col gap-1">
                  <span className="text-sm text-po-dim">{t('imageGen.inputs', 'Input images')}</span>
                  <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-sm">
                    {view.inputImages.map((input, index) => (
                      <li key={`${String(index)}-${input.path}`} className="flex flex-col select-text">
                        <span className="break-all text-po-text">
                          <PathText text={input.path} onFileLink={onFileLink} />
                        </span>
                        {/* no-untranslated-jsx: ignore - hash algorithm identifier */}
                        <span className="break-all text-po-dim">sha256 {input.sha256}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {resultTextLines(result, output).map((line, index) => (
                <span
                  key={`${String(index)}-${line}`}
                  className={`whitespace-pre-wrap break-words ${isError ? 'text-po-red' : 'text-po-dim'}`}
                >
                  <PathText text={line} onFileLink={onFileLink} />
                </span>
              ))}
              {isError && view.authFailure?.kind === 'sign_in_required' && props.openSettings ? (
                <div className="pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    data-testid="po-feature-sign-in-cta"
                    onClick={() => props.openSettings?.('providers', { anchor: 'openai-codex' })}
                  >
                    {t('imageGen.signInInProviders', 'Sign in to OpenAI Codex')}
                  </Button>
                </div>
              ) : null}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
