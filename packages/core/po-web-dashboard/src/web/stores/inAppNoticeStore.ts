import { PO_IDLE_FEEDBACK_REF_KIND, type PoNotificationRef } from '@agimon-ai/po-core/notification';
import { useSyncExternalStore } from 'react';

export interface NoticeNavigationIntent {
  readonly sessionId: string;
  readonly destination?: string;
  readonly ref?: PoNotificationRef;
  readonly eventKey?: string;
}

export interface InAppNotice {
  readonly hostId?: string;
  readonly id: string;
  readonly eventKey: string;
  readonly title: string;
  readonly body?: string;
  readonly sessionId?: string;
  readonly ref?: PoNotificationRef;
  readonly tone?: 'accent' | 'ok' | 'info' | 'error';
  readonly actionLabel?: string;
}

export interface VisibleNoticeTarget {
  readonly hostId?: string;
  readonly sessionId: string;
  readonly kind?: string;
  readonly id?: string;
}

const MAX_IN_APP_NOTICES = 5;
const DEDUPE_LIMIT = 128;

interface InAppNoticeState {
  readonly notices: readonly InAppNotice[];
  readonly pendingFocus: NoticeNavigationIntent | null;
}

let state: InAppNoticeState = { notices: [], pendingFocus: null };
const seenEventKeys = new Set<string>();
const listeners = new Set<() => void>();
const visibleTargets = new Map<string, VisibleNoticeTarget>();
let navigationHandler: ((intent: NoticeNavigationIntent) => void) | undefined;
let nextId = 1;

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeInAppNotices(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getInAppNoticeState(): InAppNoticeState {
  return state;
}

export function useInAppNotices(): InAppNoticeState {
  return useSyncExternalStore(subscribeInAppNotices, getInAppNoticeState, getInAppNoticeState);
}

export function pushInAppNotice(input: Omit<InAppNotice, 'id'>): string | undefined {
  const key = JSON.stringify([input.hostId, input.sessionId, input.eventKey]);
  if (seenEventKeys.has(key)) return undefined;
  seenEventKeys.add(key);
  if (seenEventKeys.size > DEDUPE_LIMIT) {
    const oldest = seenEventKeys.values().next().value;
    if (oldest !== undefined) seenEventKeys.delete(oldest);
  }
  if (input.sessionId && isNoticeTargetVisible(input.sessionId, input.ref, input.hostId)) return undefined;
  const id = `notice-${nextId++}`;
  const notice: InAppNotice = { ...input, id };
  const next = [...state.notices, notice].slice(-MAX_IN_APP_NOTICES);
  state = { ...state, notices: next };
  emit();
  return id;
}

function removeNotices(matches: (item: InAppNotice) => boolean): void {
  const next = state.notices.filter((item) => !matches(item));
  if (next.length === state.notices.length) return;
  state = { ...state, notices: next };
  emit();
}

export function dismissInAppNotice(id: string): void {
  removeNotices((item) => item.id === id);
}

/** Recall only idle notices for the chosen source or exact session and ref. */
export function dismissIdleInAppNotices(matchesSession: (sessionId: string) => boolean, refId?: string): void {
  removeNotices(
    (item) =>
      item.ref?.kind === PO_IDLE_FEEDBACK_REF_KIND &&
      (refId === undefined || item.ref.id === refId) &&
      item.sessionId !== undefined &&
      matchesSession(item.sessionId),
  );
}
/** Announces a transient confirmation (e.g. final approval card resolved) outside unmounting surfaces. */
export function announceStatusToast(
  title: string,
  body?: string,
  tone: 'ok' | 'info' | 'error' = 'ok',
): string | undefined {
  return pushInAppNotice({
    eventKey: `status:${Date.now()}:${nextId}`,
    title,
    ...(body ? { body } : {}),
    tone,
  });
}

export function setNoticeNavigationHandler(handler: ((intent: NoticeNavigationIntent) => void) | undefined): void {
  navigationHandler = handler;
}

export function navigateFromNotice(intent: NoticeNavigationIntent): void {
  state = { ...state, pendingFocus: intent };
  emit();
  navigationHandler?.(intent);
}

export function setPendingNoticeFocus(intent: NoticeNavigationIntent | null): void {
  state = { ...state, pendingFocus: intent };
  emit();
}

export function peekPendingNoticeFocus(sessionId: string): NoticeNavigationIntent | null {
  const pending = state.pendingFocus;
  return pending && pending.sessionId === sessionId ? pending : null;
}

export function consumePendingDestination(sessionId: string, allowedRefKinds?: readonly string[]): string | undefined {
  const pending = state.pendingFocus;
  if (!pending || pending.sessionId !== sessionId || !pending.destination) return undefined;
  if (pending.ref?.id && (!pending.ref.kind || !allowedRefKinds?.includes(pending.ref.kind))) return undefined;
  state = { ...state, pendingFocus: null };
  emit();
  return pending.destination;
}

export function consumePendingNoticeFocus(sessionId: string, kind: string): string | undefined {
  const pending = state.pendingFocus;
  if (!pending || pending.sessionId !== sessionId || pending.ref?.kind !== kind) return undefined;
  state = { ...state, pendingFocus: null };
  emit();
  return pending.ref.id;
}

/** Async completion must never consume a newer intent, even for the same session. */
export function completeNoticeNavigation(intent: NoticeNavigationIntent): void {
  if (state.pendingFocus === intent) clearPendingNoticeFocus(intent.sessionId);
}

export function clearPendingNoticeFocus(sessionId?: string): void {
  if (state.pendingFocus === null) return;
  if (sessionId !== undefined && state.pendingFocus.sessionId !== sessionId) return;
  state = { ...state, pendingFocus: null };
  emit();
}

export function registerVisibleNoticeTarget(key: string, target: VisibleNoticeTarget | null): void {
  if (!target) visibleTargets.delete(key);
  else {
    visibleTargets.set(key, target);
    removeNotices((item) => !!item.sessionId && isNoticeTargetVisible(item.sessionId, item.ref, item.hostId));
  }
}

/** True only when the exact referenced card or live dialog is currently rendered on screen. */
export function isNoticeTargetVisible(
  sessionId: string,
  ref?: { kind?: string; id?: string },
  hostId?: string,
): boolean {
  if (!ref?.kind || !ref.id) return false;
  for (const target of visibleTargets.values()) {
    const kind = ref.kind === 'question' ? 'dialog' : ref.kind;
    const visibleKind = target.kind === 'question' ? 'dialog' : target.kind;
    if (target.hostId === hostId && target.sessionId === sessionId && visibleKind === kind && target.id === ref.id)
      return true;
  }
  return false;
}

/** Test helper to reset in-memory notice state cleanly. */
export function resetInAppNotices(): void {
  state = { notices: [], pendingFocus: null };
  seenEventKeys.clear();
  visibleTargets.clear();
  navigationHandler = undefined;
  emit();
}
