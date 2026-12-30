import type { AuthorNativeAnchor, AuthorRequestRecord } from './authorViewportTypes';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

export function statusLabels(t: Translate): Record<AuthorRequestRecord['status'], string> {
  return {
    REQUESTED: t('author.ui.requestQueued', 'Request queued'),
    CHANGING: t('author.ui.agentWorking', 'Agent working'),
    CHANGED: t('author.ui.changeReady', 'Change ready'),
    COMPLETE: t('author.ui.requestCompleted', 'Request completed'),
    FAILED: t('author.ui.requestFailed', 'Request failed'),
    CANCELLED: t('author.ui.requestCancelled', 'Request cancelled'),
    UNTRACKED: t('author.ui.sentNotTracked', 'Sent, not tracked'),
  };
}

export function requestInstruction(requestText: string): string {
  const referencedContext = requestText.search(/(?:^|\s+)Referenced context "/u);
  return requestText
    .slice(0, referencedContext < 0 ? undefined : referencedContext)
    .replace(/^Please address the attached feedback\.\s*Request ID: \S+\s*/u, '')
    .trim();
}

export function documentName(path: string): string {
  return path.replaceAll('\\', '/').split('/').at(-1) || path;
}

export function anchorLabel(anchor: AuthorNativeAnchor, t: Translate): string {
  switch (anchor.kind) {
    case 'text-range':
      return anchor.startLine === anchor.endLine
        ? t('author.ui.line', 'Line {line}', { line: anchor.startLine })
        : t('author.ui.linesRange', 'Lines {start}\u2013{end}', { start: anchor.startLine, end: anchor.endLine });
    case 'cell':
      return [anchor.sheet, anchor.location].filter(Boolean).join(' · ');
    case 'slide-element':
      return t('author.ui.slideAt', 'Slide {slide} \u00b7 {location}', {
        slide: anchor.slide,
        location: anchor.location,
      });
    case 'image-rect':
      return t('author.ui.imageRegion', 'Image region');
    case 'pdf-page-rect':
      return t('author.ui.page', 'Page {page}', { page: anchor.page });
    case 'video-time-rect': {
      const minutes = Math.floor(anchor.timeSeconds / 60);
      const seconds = Math.floor(anchor.timeSeconds % 60)
        .toString()
        .padStart(2, '0');
      return t('author.ui.videoTime', 'Video {minutes}:{seconds}', { minutes, seconds });
    }
    case 'story-preview-rect':
      return `${anchor.preview.storyPath}#${anchor.preview.storyExport}`;
    case 'image-point':
      return t('author.ui.imagePoint', 'Image point');
    case 'pdf-page-point':
      return t('author.ui.pageNumberPoint', 'Page {page} point', { page: anchor.page });
    case 'video-time-point': {
      const minutes = Math.floor(anchor.timeSeconds / 60);
      const seconds = Math.floor(anchor.timeSeconds % 60)
        .toString()
        .padStart(2, '0');
      return t('author.ui.videoPoint', 'Video {minutes}:{seconds} point', { minutes, seconds });
    }
    case 'story-preview-point':
      return t('author.ui.storyPoint', '{path}#{exportName} point', {
        path: anchor.preview.storyPath,
        exportName: anchor.preview.storyExport,
      });
    case 'html-rect':
      return anchor.element === undefined
        ? t('author.ui.pageRegion', 'Page region')
        : t('author.ui.pageTag', 'Page \u00b7 {tag}', { tag: anchor.element.tag });
    case 'html-point':
      return anchor.element === undefined
        ? t('author.ui.pagePoint', 'Page point')
        : t('author.ui.pageTagPoint', 'Page \u00b7 {tag} point', { tag: anchor.element.tag });
  }
}

export function progressLabel(request: AuthorRequestRecord, t: Translate): string {
  const total = request.regions.length;
  const pending = request.pendingRegions?.length;
  if (request.status === 'CHANGING' && request.currentOperation === 'Agent is working on this request')
    return t('author.ui.processingRequest', 'Processing request');
  if (request.status === 'CHANGING' && pending !== undefined)
    return t('author.ui.annotationsApplied', '{count} of {total} annotations applied', {
      count: total - pending,
      total,
    });
  if (request.status === 'CHANGED') return t('author.ui.changesAppliedAwaitingSave', 'Changes applied · awaiting save');
  if (request.status === 'COMPLETE')
    return t('author.ui.agentFinishedProcessingThisRequest', 'Agent finished processing this request');
  if (request.status === 'FAILED') return t('author.ui.stoppedWithAnError', 'Stopped with an error');
  if (request.status === 'CANCELLED') return t('author.ui.stoppedBeforeCompletion', 'Stopped before completion');
  if (request.status === 'UNTRACKED')
    return t(
      'author.ui.sentToTheAgentSeeItsSessionForTheOutcome',
      'Sent to the agent · see its session for the outcome',
    );
  return total === 1
    ? t('author.ui.annotationsQueuedOne', '{count} annotation queued', { count: total })
    : t('author.ui.annotationsQueued', '{count} annotations queued', { count: total });
}
