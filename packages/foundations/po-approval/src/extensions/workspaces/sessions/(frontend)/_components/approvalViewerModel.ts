/**
 * Loading rules for the native evidence and report viewers, kept free of React so tests can drive them.
 *
 * DESIGN PATTERNS:
 * - Pins are found by path among evidence pins (never list position); a file without a pin reads as unavailable.
 * - HTML is always wrapped by `buildPinnedHtmlReportDocument`, so it renders under the scriptless report policy.
 */
import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import {
  buildPinnedHtmlReportDocument,
  pinIndexForArtifact,
  pinnedReportRef,
  type ApprovalEvidencePreview,
  type PinnedReportAsset,
} from '../_lib/approvalActivityModel';
import type { ApprovalReportBody } from './ApprovalReportView.types';
import type { EvidencePreviewBody } from './EvidencePreviewView.types';

export type ReadEvidence = (
  sessionId: string,
  approvalId: string,
  revision: number,
  pinIndex: number,
  options?: { readonly full?: boolean },
) => Promise<ApprovalEvidencePreview>;

type Translate = (key: string, fallback: string) => string;

/** One listed file and the pinned snapshot it opens, if any. */
export interface EvidenceItem {
  readonly path: string;
  readonly label: string;
  readonly pinIndex?: number;
}

export function evidenceItems(card: ApprovalCardWire): EvidenceItem[] {
  return (card.artifacts ?? []).map(({ path, label }) => {
    const pinIndex = pinIndexForArtifact(card, path);
    return { path, label, ...(pinIndex === undefined ? {} : { pinIndex }) };
  });
}

/** Loads one listed file's pinned snapshot as the evidence viewer shows it. */
export async function loadEvidenceBody(
  read: ReadEvidence,
  sessionId: string,
  card: ApprovalCardWire,
  item: EvidenceItem,
  t: Translate,
): Promise<EvidencePreviewBody> {
  if (item.pinIndex === undefined)
    return { kind: 'failed', message: t('approval.ui.artifactUnavailable', 'This artifact is unavailable.') };
  const preview = await read(sessionId, card.id, card.revision, item.pinIndex);
  if (!preview.ok) return { kind: 'failed', message: preview.message };
  const isHtml = preview.encoding === 'utf8' && preview.mimeType === 'text/html';
  return {
    kind: 'ready',
    label: preview.label || item.label,
    mimeType: preview.mimeType,
    encoding: preview.encoding,
    content: isHtml
      ? buildPinnedHtmlReportDocument(preview.content, preview.path || item.path, []).html
      : preview.content,
    sizeBytes: preview.sizeBytes,
    sha256: preview.sha256,
    ...(preview.truncated ? { truncated: true } : {}),
  };
}

const REPORT_ASSET = /\.(css|png|jpe?g|gif|webp|svg)$/iu;

/** Loads the card's pinned HTML report whole, with its pinned CSS and images inlined under the report policy. */
export async function loadReportBody(
  read: ReadEvidence,
  sessionId: string,
  card: ApprovalCardWire,
  t: Translate,
): Promise<ApprovalReportBody> {
  const report = pinnedReportRef(card);
  if (report === undefined)
    return {
      kind: 'failed',
      message: t('approval.report.notPinned', 'This report was not saved with the request.'),
    };
  const preview = await read(sessionId, card.id, card.revision, report.pinIndex, { full: true });
  if (!preview.ok)
    return preview.code === 'too_large' ? { kind: 'too_large' } : { kind: 'failed', message: preview.message };
  const siblings = (card.pinnedArtifacts ?? []).filter(
    (pin) => pin.pinIndex !== report.pinIndex && pin.role !== 'report' && REPORT_ASSET.test(pin.path),
  );
  const assets: PinnedReportAsset[] = [];
  for (const pin of siblings) {
    const asset = await read(sessionId, card.id, card.revision, pin.pinIndex);
    // A shortened asset would corrupt the page; leave it out and let the report show without it.
    if (asset.ok && !asset.truncated)
      assets.push({ path: pin.path, mimeType: asset.mimeType, encoding: asset.encoding, content: asset.content });
  }
  const built = buildPinnedHtmlReportDocument(preview.content, report.path, assets);
  return { kind: 'ready', html: built.html, omittedImages: built.omittedImages };
}
