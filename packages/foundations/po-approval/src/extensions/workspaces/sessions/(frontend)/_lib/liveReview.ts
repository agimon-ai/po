import type { liveDesktopConsent, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import type { ApprovalCardWire } from '../../../../../types/approvalActivity';

export interface LiveSource {
  sessionId: string | null;
  send: WebPluginSlotProps['sendSessionFrame'];
  replies: Pick<typeof liveDesktopConsent.privateReplies, 'subscribe'>;
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}
// Keep boundaries visible even for multiline input, whitespace and direction overrides.
function literal(value: string) {
  return JSON.stringify(value).replace(
    /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}
export function liveContent(operation: string, data: unknown) {
  if (!record(data) || !record(data.target)) return;
  const {
    target,
    role,
    label,
    action,
    capabilities,
    durationMinutes,
    retention,
    provider,
    model,
    billingSource,
    reason,
  } = data;
  const display = target.scope === 'display';
  const area =
    display && text(target.displayName)
      ? 'Display: ' + literal(target.displayName)
      : target.scope === undefined && text(target.applicationName) && text(target.windowTitle)
        ? 'App: ' + literal(target.applicationName) + '\nWindow: ' + literal(target.windowTitle)
        : undefined;
  if (!area) return;
  if (operation === 'computer_live_request') {
    if (
      !record(capabilities) ||
      capabilities.vision !== true ||
      capabilities.hybridInput !== false ||
      typeof capabilities.control !== 'boolean' ||
      (display && capabilities.control) ||
      !text(provider) ||
      !text(model) ||
      !text(billingSource) ||
      !text(reason) ||
      (retention !== 'record' && retention !== 'ephemeral') ||
      (durationMinutes !== 5 && durationMinutes !== 15 && durationMinutes !== 30)
    )
      return;
    return [
      area,
      'Provider: ' + literal(provider),
      'Model: ' + literal(model),
      'Billed to: ' + literal(billingSource),
      'Reason: ' + literal(reason),
      durationMinutes + ' min · ' + (retention === 'record' ? 'Save silent video' : 'No recording'),
      capabilities.control
        ? 'Ask before each click or text entry. Po can scroll, focus and expand without asking.'
        : 'Look and point only.',
    ].join('\n');
  }
  if (operation !== 'live_desktop.high_impact_act' || display || !text(role) || !text(label) || !record(action)) return;
  let instruction: string;
  if (action.kind === 'type' && typeof action.text === 'string') instruction = 'Type: ' + literal(action.text);
  else if (action.kind === 'press') instruction = 'Click once';
  else return;
  return [area, 'Control: ' + literal(label), 'Role: ' + literal(role), instruction].join('\n');
}
export function useLiveReview(card: ApprovalCardWire, source: LiveSource | undefined, active: boolean) {
  const {
    id,
    revision,
    operation: { name },
  } = card;
  const required = name === 'computer_live_request' || name === 'live_desktop.high_impact_act';
  const { sessionId, send, replies } = source ?? {};
  const key =
    required &&
    active &&
    card.ownerOnly === true &&
    card.requirement === 'human' &&
    card.canInspectEvidence !== false &&
    sessionId
      ? JSON.stringify([sessionId, id, revision, name])
      : undefined;
  const [response, setResponse] = useState<{
    key: string;
    send: LiveSource['send'];
    replies: LiveSource['replies'];
    content: string;
    liveReviewId: string;
  }>();
  useEffect(() => {
    setResponse(undefined);
    if (!key || !sessionId || !send || !replies) return;
    const unsubscribe = replies.subscribe((session, approvalId, data) => {
      if (session !== sessionId || approvalId !== id) return;
      if (!record(data) || data.revision !== revision || !text(data.liveReviewId) || data.liveReviewId.length > 200) {
        setResponse(undefined);
        return;
      }
      const content = liveContent(name, data);
      setResponse(content ? { key, send, replies, content, liveReviewId: data.liveReviewId } : undefined);
    });
    try {
      send(sessionId, { type: 'computer_use_state', payload: { action: 'live_details', approvalId: id } });
    } catch {
      unsubscribe();
      return;
    }
    return unsubscribe;
  }, [key, sessionId, send, replies, id, name, revision]);
  // The server binds the receipt to the transport. Never reuse it across sources or revisions.
  const review =
    key && response?.key === key && response.send === send && response.replies === replies ? response : undefined;
  return {
    required,
    content: review?.content,
    liveReviewId: review?.liveReviewId,
    blocked: required && !review,
    invalidate: () => setResponse(undefined),
  };
}
