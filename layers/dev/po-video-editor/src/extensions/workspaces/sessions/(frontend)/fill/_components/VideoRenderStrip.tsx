import { useT } from '@agimon-ai/po-core/web';
import { Button, CloseIcon, Spinner } from '@agimon-ai/po-web-components';
import type { ReactNode, RefObject } from 'react';

import type { VideoRenderResult } from '../../../../../../types/videoEditor';
import {
  formatElapsed,
  formatMegabytes,
  MAX_PLAYABLE_BYTES,
  renderLocation,
  type VideoAction,
  type VideoFailure,
} from '../_lib/videoFailure';
import { isLargeRenderInVideosSource } from '../_lib/videoFilter';
import { CopyPathButton } from './VideoAssets';

/** What the strip above the panel says about this composition's render. */
export type VideoRenderStripState =
  | { status: 'none' }
  | { status: 'rendering' | 'cancelling'; elapsedSeconds: number; connectionLost?: boolean }
  | { status: 'cancelled' }
  | { status: 'cancel_requested' }
  | { status: 'statusLost' }
  | { status: 'complete'; result: VideoRenderResult; finishedAt: string; stale: boolean }
  | { status: 'failed'; failure: VideoFailure };

/** Title and description for one failure; `fallback` titles a cause the map has no copy for. */
export function useFailureCopy() {
  const t = useT();
  return (failure: VideoFailure, fallback: string): { title: string; description?: string } => {
    switch (failure.cause) {
      case 'missing_index_html':
        return { title: t('videoEditor.missingIndexHtml', 'This video needs an index.html') };
      case 'composition_at_root':
        return { title: t('videoEditor.compositionAtRoot', 'Put this video in its own folder') };
      case 'render_failed':
        return {
          title: failure.reason
            ? t('videoEditor.renderFailedReason', 'Render failed: {reason}', { reason: failure.reason })
            : t('videoEditor.renderFailed', 'Render failed'),
        };
      case 'not_found':
        return {
          title: t('videoEditor.notFound', 'This video was moved or deleted.'),
          description: t('videoEditor.notFoundHint', 'Open it again from Artifacts > Videos.'),
        };
      case 'not_available':
        return { title: t('videoEditor.notAvailable', 'This video is not available in this session.') };
      case 'remote_browser':
        return {
          title: t('videoEditor.remoteBrowser', 'Live preview plays on the computer running this session'),
          description: t(
            'videoEditor.remoteBrowserHint',
            'Render an MP4 to watch it here, or open Po on that computer to play and mark frames.',
          ),
        };
      case 'studio_unavailable':
        return {
          title: t('videoEditor.studioUnavailable', 'HyperFrames Studio is unavailable.'),
          description: t('videoEditor.studioUnavailableHint', 'Retry to start Studio again.'),
        };
      case 'lost_connection':
        return {
          title: t('videoEditor.lostConnection', 'Lost connection to the host.'),
          description: t('videoEditor.lostConnectionHint', 'Check your connection, then try again.'),
        };
      default:
        return { title: fallback, description: failure.reason || undefined };
    }
  };
}

export interface FailureActionsProps {
  failure: VideoFailure;
  onTryAgain?: () => void;
  tryAgainDisabled?: boolean;
  onCheckAgain?: () => void;
  /** Absent in hosts without a composer, which hides Ask Po to fix. */
  onAskPo?: (failure: VideoFailure) => void;
  /** The Render MP4 control, with its disabled reason, for the `render` action. */
  render?: ReactNode;
  /** Ask Po to fix put its instruction in the composer. */
  drafted?: boolean;
}

/** The map's actions for one failure, in its order; the first is primary. */
export function FailureActions(props: FailureActionsProps) {
  const t = useT();
  const { failure } = props;
  const labels: Record<Exclude<VideoAction, 'render'>, [string, (() => void) | undefined]> = {
    askPo: [t('videoEditor.askPo', 'Ask Po to fix'), props.onAskPo && (() => props.onAskPo?.(failure))],
    checkAgain: [t('videoEditor.checkAgain', 'Check again'), props.onCheckAgain],
    tryAgain: [t('videoEditor.tryAgain', 'Try again'), props.onTryAgain],
  };
  const shown = failure.actions.filter((action) => (action === 'render' ? props.render : labels[action][1]));
  if (shown.length === 0 && !props.drafted) return null;
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {shown.map((action, index) => {
        if (action === 'render') return <span key={action}>{props.render}</span>;
        const [label, onClick] = labels[action];
        const disabled = action === 'tryAgain' && props.tryAgainDisabled === true;
        return (
          <Button
            key={action}
            variant={index === 0 ? 'primary' : 'outline'}
            size="sm"
            disabled={disabled}
            onClick={onClick}
          >
            {label}
          </Button>
        );
      })}
      {props.drafted ? (
        <p role="status" className="w-full text-center text-sm text-po-dim">
          {t('videoEditor.askPoDrafted', 'Added to your message. Review it and send.')}
        </p>
      ) : null}
    </div>
  );
}

export interface VideoRenderStripProps {
  state: VideoRenderStripState;
  /** The host said this browser is not on it, which changes the too-large copy. */
  remote?: boolean;
  cancelRef?: RefObject<HTMLButtonElement | null>;
  onCancel?: () => void;
  onCheckAgain?: () => void;
  onDismiss?: () => void;
  /** Absent when no tab can show the MP4. */
  onOpen?: () => void;
  onRender?: () => void;
  /** Shares the container's unsaved/loading gate with failed-strip Try again. */
  renderDisabled?: boolean;
  renderDisabledReason?: string;
  onAskPo?: (failure: VideoFailure) => void;
  drafted?: boolean;
}

function finishedTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

/** One line above the panel body, in every panel state, for the render this session holds. */
export function VideoRenderStrip(props: VideoRenderStripProps) {
  const t = useT();
  const failureCopy = useFailureCopy();
  const { state } = props;
  if (state.status === 'none') return null;
  const dismiss = props.onDismiss ? (
    <Button
      variant="ghost"
      size="icon"
      aria-label={t('videoEditor.dismiss', 'Dismiss')}
      className="ml-auto"
      onClick={props.onDismiss}
    >
      <CloseIcon aria-hidden />
    </Button>
  ) : null;
  return (
    <div
      data-testid="video-render-strip"
      className="flex shrink-0 flex-wrap items-center gap-2 rounded border border-po-border bg-po-panel px-3 py-2 text-sm text-po-text"
    >
      {state.status === 'rendering' ? (
        <>
          <Spinner />
          <span role="status">{t('videoEditor.rendering', 'Rendering MP4...')}</span>
          <span aria-hidden className="font-mono text-po-dim tabular-nums">
            {formatElapsed(state.elapsedSeconds)}
          </span>
          {state.connectionLost ? (
            <>
              <span role="alert" className="text-po-red">
                {t('videoEditor.renderConnectionLost', 'Lost connection. The render keeps going on the host.')}
              </span>
              <Button variant="outline" size="sm" onClick={props.onCheckAgain}>
                {t('videoEditor.checkAgain', 'Check again')}
              </Button>
            </>
          ) : null}
          <Button ref={props.cancelRef} variant="outline" size="sm" className="ml-auto" onClick={props.onCancel}>
            {t('videoEditor.cancel', 'Cancel')}
          </Button>
        </>
      ) : state.status === 'cancelling' ? (
        <>
          <Spinner />
          <span role="status">{t('videoEditor.cancelling', 'Cancelling...')}</span>
          {state.connectionLost ? (
            <>
              <span role="alert" className="text-po-red">
                {t('videoEditor.cancelConnectionLost', 'Lost connection while cancelling.')}
              </span>
              <Button variant="outline" size="sm" onClick={props.onCheckAgain}>
                {t('videoEditor.checkAgain', 'Check again')}
              </Button>
            </>
          ) : null}
        </>
      ) : state.status === 'cancelled' ? (
        <>
          <span role="status" className="min-w-0 flex-1">
            {t('videoEditor.renderCancelled', 'Render cancelled. No MP4 was saved.')}
          </span>
          {dismiss}
        </>
      ) : state.status === 'cancel_requested' ? (
        <>
          <span role="status" className="min-w-0 flex-1">
            {t('videoEditor.renderCancelUnconfirmed', 'Cancellation requested. Check project renders for an output.')}
          </span>
          {props.onCheckAgain ? (
            <Button variant="outline" size="sm" onClick={props.onCheckAgain}>
              {t('videoEditor.checkAgain', 'Check again')}
            </Button>
          ) : null}
          {dismiss}
        </>
      ) : state.status === 'statusLost' ? (
        <>
          <span role="status" className="min-w-0 flex-1">
            {t(
              'videoEditor.renderStatusLost',
              'Render status was lost when the host restarted. Check Artifacts > Videos for the MP4.',
            )}
          </span>
          {dismiss}
        </>
      ) : state.status === 'failed' ? (
        <>
          <span role="alert" className="min-w-0 flex-1 text-po-red">
            {failureCopy(state.failure, t('videoEditor.renderFailed', 'Render failed')).title}
          </span>
          {props.renderDisabledReason ? (
            <span className="text-xs text-po-dim">{props.renderDisabledReason}</span>
          ) : null}
          <FailureActions
            failure={state.failure}
            onTryAgain={props.onRender}
            tryAgainDisabled={props.renderDisabled}
            onCheckAgain={props.onCheckAgain}
            onAskPo={props.onAskPo}
            drafted={props.drafted}
          />
          {dismiss}
        </>
      ) : state.status === 'complete' ? (
        <RenderReceipt {...props} state={state} finished={finishedTime(state.finishedAt)} dismiss={dismiss} />
      ) : null}
    </div>
  );
}

function RenderReceipt(
  props: VideoRenderStripProps & {
    state: Extract<VideoRenderStripState, { status: 'complete' }>;
    finished: string;
    dismiss: ReactNode;
  },
) {
  const t = useT();
  const { result, stale } = props.state;
  const location = renderLocation(result.path);
  return (
    <>
      <p role="status" className="min-w-0 flex-1 break-words">
        {stale
          ? t('videoEditor.renderedStale', 'Rendered at {time}, before your latest changes.', { time: props.finished })
          : t('videoEditor.renderedAt', 'Rendered at {time} in {seconds}s.', {
              time: props.finished,
              seconds: Math.round(result.seconds),
            })}{' '}
        {t('videoEditor.savedTo', 'Saved to {path} ({size} MB), {where}.', {
          path: location.shown,
          size: formatMegabytes(result.bytes),
          where: location.artifact
            ? t('videoEditor.sessionArtifacts', 'Session artifacts')
            : t('videoEditor.repository', 'Repository'),
        })}
        {result.audioLoweredDb === null
          ? null
          : ` ${t('videoEditor.audioLowered', 'Audio lowered {db} dB', { db: result.audioLoweredDb })}`}
      </p>
      {result.bytes > MAX_PLAYABLE_BYTES ? (
        isLargeRenderInVideosSource(result.path) ? (
          <span className="text-po-dim">
            {t(
              'videoEditor.tooLargeVideosRow',
              'Over 128 MiB inline preview limit. Use Artifacts > Videos row actions to open or download it.',
            )}
          </span>
        ) : (
          <span className="flex flex-wrap items-center gap-2 text-po-dim">
            <span>
              {t(
                'videoEditor.tooLargeCopyPath',
                'Over 128 MiB inline preview limit. Copy the path below to open it from the project folder.',
              )}
            </span>
            <CopyPathButton value={result.path} />
          </span>
        )
      ) : props.onOpen ? (
        <Button variant="outline" size="sm" onClick={props.onOpen}>
          {t('videoEditor.openMp4', 'Open MP4')}
        </Button>
      ) : null}
      {props.dismiss}
    </>
  );
}
