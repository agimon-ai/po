import type {
  AuthorAnnotationView,
  AuthorAnnotationViewStatus,
  AuthorCaptureView,
} from '../../../../../types/authorApi';

type Translate = (key: string, fallback: string, values?: Record<string, string | number>) => string;

/** Display order of the status chips and the summary counts. */
export const AUTHOR_ANNOTATION_STATUSES: readonly AuthorAnnotationViewStatus[] = [
  'open',
  'addressed',
  'unclear',
  'impossible',
];

export function annotationStatusLabel(status: AuthorAnnotationViewStatus, t: Translate): string {
  switch (status) {
    case 'open':
      return t('author.ui.annotationOpen', 'Open');
    case 'addressed':
      return t('author.ui.annotationAddressed', 'Addressed');
    case 'unclear':
      return t('author.ui.annotationUnclear', 'Unclear');
    case 'impossible':
      return t('author.ui.annotationImpossible', 'Impossible');
  }
}

export function annotationStatusCounts(
  capture: Pick<AuthorCaptureView, 'annotations'>,
): Record<AuthorAnnotationViewStatus, number> {
  const counts: Record<AuthorAnnotationViewStatus, number> = { open: 0, addressed: 0, unclear: 0, impossible: 0 };
  for (const annotation of capture.annotations) counts[annotation.status] += 1;
  return counts;
}

/** One line per capture, for example "2 of 3 answered". */
export function captureSummary(capture: Pick<AuthorCaptureView, 'annotations'>, t: Translate): string {
  const counts = annotationStatusCounts(capture);
  return t('author.ui.annotationsAnswered', '{answered} of {total} answered', {
    answered: capture.annotations.length - counts.open,
    total: capture.annotations.length,
  });
}

/** What pressing a chip reveals: the agent's note, then its evidence, or why there is nothing yet. */
export function annotationDetail(annotation: AuthorAnnotationView, t: Translate): string {
  if (annotation.status === 'open' || annotation.note === undefined)
    return t('author.ui.annotationAwaitingAgent', 'Waiting for the agent to answer.');
  return annotation.evidenceRef === undefined
    ? annotation.note
    : t('author.ui.annotationNoteEvidence', '{note} Evidence: {evidence}', {
        note: annotation.note,
        evidence: annotation.evidenceRef,
      });
}

export function captureFileName(path: string): string {
  return path.split('/').at(-1) || path;
}
