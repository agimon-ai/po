import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { reviewBadge } from '../_components/galleryRows';
import { closeStoryReview, type ReviewTarget } from './storyReviewOverlay';
import type { StoryReviewDetail } from './storyReviewStore';
import type * as Store from './storyReviewStore';

type Action = 'fix' | 'propose-rule' | 'confirm' | 'reopen' | 'rerun';
export type ReviewSheetProps = {
  title: string;
  subsystem?: string;
  metadata: ReactNode;
  status: string;
  audit: ReactNode;
  frames: readonly string[];
  frame: number;
  setFrame: (index: number) => void;
  issues: readonly { frame: string; target: string; title: string; measure: string }[];
  index: number;
  select: (index: number) => void;
  selected: boolean;
  toggle: () => void;
  note: string;
  updateNote: (value: string) => void;
  category: string;
  outcome: string;
  reason?: string;
  after: boolean;
  compare?: (value: boolean) => void;
  approval: string;
  openApproval?: () => void;
  inspection?: string;
  preview?: ReactNode;
  image?: string;
  imageError?: string;
  retryImage?: () => void;
  pins?: ReturnType<typeof reviewPins>;
  disabled: boolean;
  canRequest: boolean;
  busy: boolean;
  run?: (action: Action) => Promise<void>;
};
function reviewPins(review: Pick<StoryReviewDetail, 'findings'>, frameId: string) {
  return review.findings.flatMap(({ frameId: id, bbox, message }, index) => {
    if (id !== frameId || !bbox) return [];
    const [x, y, w, h] = bbox;
    if (!(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1)) return [];
    const percent = (v: number) => (v * 100 + '%') as `${number}%`;
    return [{ index, message, style: { left: percent(x), top: percent(y), width: percent(w), height: percent(h) } }];
  });
}
function findingState(events: StoryReviewDetail['dispositions'], id: string) {
  const event = events
    .slice()
    .reverse()
    .find((e) => e.findingId === id);
  const request = event?.requestId ? events.find((e) => e.requestId === event.requestId && e.delivery) : undefined;
  const outcome =
    event?.status === 'requested'
      ? 'Requested (' + (typeof request?.delivery === 'string' ? request.delivery : 'pending') + ')'
      : event?.status === 'addressed-verified'
        ? 'Addressed (verified)'
        : event?.status === 'addressed-confirmed'
          ? 'Addressed (confirmed)'
          : event?.status === 'blocked'
            ? 'Blocked'
            : event?.status === 'unresolved'
              ? 'Unresolved'
              : 'Open';
  return { outcome, event, request };
}
function anchoredRequest(
  row: Pick<StoryReviewDetail, 'reviewId' | 'revision' | 'findings'>,
  selected: ReadonlySet<string>,
  notes: ReadonlyMap<string, string>,
  kind: 'fix' | 'propose-rule',
) {
  const findingIds = row.findings.map((f) => f.findingId).filter((id) => selected.has(id));
  return {
    reviewId: row.reviewId,
    reviewRevision: row.revision,
    kind,
    findingIds,
    notes: findingIds.flatMap((findingId) => {
      const text = notes.get(findingId)?.trim();
      return text ? [{ findingId, text }] : [];
    }),
  };
}
const approvals: Record<string, string> = {
  none: 'None',
  pending: 'Pending (open approval card)',
  'approved-applying': 'Approved - recording baseline',
  approved: 'Approved baseline',
  denied: 'Denied',
  cancelled: 'Cancelled',
  failed: 'Failed',
  'interrupted-unverified': 'Interrupted - unverified',
  stale: 'Stale (re-approval required)',
};
function label(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
export function useReviewSheet(
  api: Pick<typeof Store, 'readStoryFrame' | 'requestStoryReview' | 'disposeStoryFinding' | 'rerunStoryReview'>,
  target: ReviewTarget,
  row: StoryReviewDetail,
  refresh: () => Promise<void>,
  host: Pick<WebPluginSlotProps, 'ownerLiveStatus' | 'openHome' | 'transcriptEntry' | 'toolInteraction'>,
  t: Parameters<typeof reviewBadge>[1],
): ReviewSheetProps {
  const { sessionId, reviewId } = target;
  const live = host.ownerLiveStatus;
  const readOnly =
    host.toolInteraction === 'inspect' ||
    (!!live && (live.authorization !== 'interactive' || live.freshness !== 'live' || live.connection !== 'connected'));
  function openApproval() {
    const entry = row.approvalId && host.transcriptEntry?.resolve?.(sessionId, row.approvalId);
    const fallback = () =>
      host.openHome?.({ section: 'approvals', hostId: sessionId.includes('/') ? sessionId.split('/')[0] : undefined });
    closeStoryReview();
    if (entry && host.transcriptEntry)
      void host.transcriptEntry.focus(sessionId, entry).then((found) => {
        if (!found) fallback();
      }, fallback);
    else fallback();
  }
  const { provenance: p, findings, revision, dispositions } = row;
  const manifest = p.frameManifest;
  const [choice, choose] = useState({ frameId: target.frameId ?? manifest[0]?.frameId, id: '' });
  const frame = Math.max(
    0,
    manifest.findIndex((f) => f.frameId === choice.frameId),
  );
  const original = manifest[frame];
  const index = findings.findIndex((f) => f.frameId === original?.frameId && (!choice.id || f.findingId === choice.id));
  const finding = findings[index];
  const id = finding?.findingId ?? '';
  const { outcome, event, request } = findingState(dispositions, id);
  const [selected, include] = useState(() => new Set(id ? [id] : []));
  const [notes, edit] = useState(new Map<string, string>());
  const savedNote = Array.isArray(request?.notes)
    ? request.notes.find(
        (item: unknown) => typeof item === 'object' && item !== null && 'findingId' in item && item.findingId === id,
      )
    : undefined;
  const [comparison, compare] = useState<unknown>();
  const canCompare =
    event?.status === 'addressed-verified' &&
    typeof event.replacementReviewId === 'string' &&
    typeof event.replacementFrameId === 'string';
  const after = canCompare && comparison === event?.afterDigest && !!comparison;
  const source = after ? String(event?.replacementReviewId) : reviewId;
  const frameId = after ? String(event?.replacementFrameId) : original?.frameId;
  const [retry, reload] = useState(0);
  const imageKey = JSON.stringify([source, frameId, original?.sha256, retry]);
  const [image, setImage] = useState<{ key: string; uri?: string; error?: string }>();
  useEffect(() => {
    let active = true;
    if (frameId)
      void api
        .readStoryFrame(sessionId, source, frameId)
        .then((result) => {
          if (active)
            setImage(result.ok ? { key: imageKey, uri: result.data } : { key: imageKey, error: result.error });
        })
        .catch(() => {
          if (active) setImage({ key: imageKey, error: 'Frame unavailable' });
        });
    return () => {
      active = false;
    };
  }, [api, sessionId, source, frameId, imageKey]);
  const [busy, setBusy] = useState(false);
  const [message, notify] = useState('');
  const lock = useRef(false);
  const keys = useRef(new Map<string, string>());
  const status = reviewBadge(row, t);
  const reviewing = ['queued', 'dispatched', 'unsent', 'failed-retryable'].includes(row.status);
  const disabled = readOnly || busy || row.stale || row.status !== 'completed';
  const included = new Set(
    findings
      .filter((f) => selected.has(f.findingId) && findingState(dispositions, f.findingId).outcome === 'Open')
      .map((f) => f.findingId),
  );
  const failed = request?.delivery === 'failed' || request?.delivery === 'pending';
  const canRequest = failed || (included.size > 0 && included.size <= 20);
  async function run(action: Action) {
    if (readOnly || lock.current || (action === 'rerun' && reviewing) || (disabled && action !== 'rerun')) return;
    lock.current = true;
    setBusy(true);
    try {
      const fence = { reviewId, reviewRevision: revision };
      const send = (kind: 'fix' | 'propose-rule') => {
        if (failed && request && kind === 'fix')
          return api.requestStoryReview(sessionId, {
            reviewId,
            kind,
            reviewRevision: Number(request.reviewRevision),
            requestId: String(request.requestId),
            findingIds: request.findingIds as string[],
            notes: request.notes as { findingId: string; text: string }[] | undefined,
          });
        const body = anchoredRequest(row, included, notes, kind);
        const fingerprint = JSON.stringify(body);
        const requestId =
          keys.current.get(fingerprint) ?? 'story-' + Date.now() + '-' + Math.random().toString(36).slice(2);
        keys.current.set(fingerprint, requestId);
        return api.requestStoryReview(sessionId, { ...body, requestId });
      };
      const result = await (action === 'rerun'
        ? api.rerunStoryReview(sessionId, reviewId)
        : action === 'confirm' || action === 'reopen'
          ? api.disposeStoryFinding(sessionId, { ...fence, findingId: id, status: action })
          : send(action));
      if (!result.ok) {
        notify(
          result.status === 409
            ? 'Review changed (409). Check the refreshed findings. Notes retained.'
            : result.status === 422
              ? 'Cannot verify (422). ' + result.error
              : result.error,
        );
        if (result.status === 409) await refresh();
        return;
      }
      const data = result.data;
      notify(
        'request' in data
          ? data.request.delivery === 'prepared'
            ? 'Rule proposal prepared. Human approval required. No rule applied.'
            : 'Request: ' + data.request.delivery
          : label(data.status) + ('reason' in data && data.reason ? ' · ' + data.reason : ''),
      );
      await refresh();
    } catch {
      notify('Delivery uncertain. Check the review before retrying.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const frames = manifest.map((f) =>
    label(
      String(
        (f.stepDescriptor as { action?: string } | undefined)?.action ??
          (typeof f.label === 'string' ? f.label : f.frameId),
      ),
    ),
  );
  const inspection = row.inspection;
  const digest = after ? String(event?.afterDigest) : original?.sha256;
  const platform = p.platform ?? 'Web';
  return {
    title: p.componentTitle || p.storyExport,
    subsystem: p.subsystemId,
    metadata: [
      platform,
      p.resolvedColorScheme + ' · Theme verification unavailable',
      /native|rnw/i.test(platform) ? 'Not verified on physical iOS' : '',
      p.viewport.width + ' × ' + p.viewport.height,
      'Revision ' + revision,
      ...p.incompleteEvidence.map((e) => (typeof e === 'string' ? e : e.impact)),
    ]
      .filter(Boolean)
      .join(' · '),
    status: [status, row.reason, readOnly ? 'Read only' : '', message].filter(Boolean).join(' · '),
    audit:
      (after ? 'Replacement' : 'Original') +
      ' · ' +
      (digest?.slice(0, 8) ?? 'Missing') +
      ' · ' +
      new Date(row.capturedAt).toISOString() +
      ' · Po review',
    frames,
    frame,
    setFrame: (i) => {
      choose({ frameId: manifest[i]!.frameId, id: '' });
      compare(undefined);
    },
    issues: findings.map((f) => ({
      frame: frames[manifest.findIndex((m) => m.frameId === f.frameId)] ?? 'Unknown',
      target: f.elementRef ?? f.ruleId,
      title: f.message,
      measure: f.observed ?? f.severity,
    })),
    index,
    select: (i) => {
      const f = findings[i]!;
      if (f.frameId) choose({ frameId: f.frameId, id: f.findingId });
      compare(undefined);
    },
    selected: selected.has(id),
    toggle: () => {
      const next = new Set(selected);
      if (!next.delete(id)) next.add(id);
      include(next);
    },
    note: notes.get(id) ?? (typeof savedNote?.text === 'string' ? savedNote.text : ''),
    updateNote: (text) => edit(new Map(notes).set(id, text)),
    category: label(finding?.category ?? 'Findings'),
    outcome,
    reason: typeof event?.reason === 'string' ? event.reason : undefined,
    after,
    compare: canCompare ? (v) => compare(v ? event?.afterDigest : undefined) : undefined,
    approval:
      (approvals[row.targetApprovalStatus] ?? row.targetApprovalStatus) +
      (row.targetApprovalStatus === 'approved' && row.contentDigest ? ' ' + row.contentDigest.slice(0, 8) : ''),
    openApproval: row.targetApprovalStatus === 'pending' ? openApproval : undefined,
    inspection: inspection
      ? 'Read-only inspection · Revision directory ' +
        (inspection.revisionDirExists ? 'present' : 'missing') +
        ' · Manifest ' +
        (inspection.manifestReadable ? 'readable' : inspection.manifestFound ? 'unreadable' : 'missing') +
        ' · Prior verified baseline untouched'
      : undefined,
    image: image?.key === imageKey ? image.uri : undefined,
    imageError: !frameId ? 'No saved frame' : image?.key === imageKey ? image.error : undefined,
    retryImage: () => reload(retry + 1),
    pins: after || !frameId ? [] : reviewPins(row, frameId),
    disabled,
    canRequest,
    busy: readOnly || busy || reviewing,
    run,
  };
}
