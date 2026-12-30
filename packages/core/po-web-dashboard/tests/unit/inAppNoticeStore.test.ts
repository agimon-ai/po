import { PO_IDLE_FEEDBACK_REF_KIND } from '@agimon-ai/po-core/notification';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  announceStatusToast,
  clearPendingNoticeFocus,
  consumePendingDestination,
  consumePendingNoticeFocus,
  dismissIdleInAppNotices,
  dismissInAppNotice,
  getInAppNoticeState,
  isNoticeTargetVisible,
  navigateFromNotice,
  peekPendingNoticeFocus,
  pushInAppNotice,
  registerVisibleNoticeTarget,
  resetInAppNotices,
  setNoticeNavigationHandler,
  setPendingNoticeFocus,
  subscribeInAppNotices,
} from '../../src/web/stores/inAppNoticeStore';

afterEach(() => resetInAppNotices());

describe('in-app notice store', () => {
  it('skips visible questions without suppressing another host or session with the same server key', () => {
    const ref = { kind: 'question', id: 'req-42' };
    const notice = { hostId: 'mac', sessionId: 's', eventKey: 'same', title: 'Question', ref };
    pushInAppNotice(notice);
    pushInAppNotice({ ...notice, hostId: 'cloud' });
    pushInAppNotice({ ...notice, sessionId: 'other' });
    expect(pushInAppNotice(notice)).toBeUndefined();
    registerVisibleNoticeTarget('active', { hostId: 'mac', sessionId: 's', kind: 'dialog', id: ref.id });
    expect(pushInAppNotice({ ...notice, eventKey: 'second' })).toBeUndefined();
    expect(
      getInAppNoticeState().notices.map(({ hostId, sessionId, eventKey }) => [hostId, sessionId, eventKey]),
    ).toEqual([
      ['cloud', 's', 'same'],
      ['mac', 'other', 'same'],
    ]);
    setPendingNoticeFocus({ sessionId: 'cloud/s', ref });
    expect(consumePendingNoticeFocus('mac/s', 'question')).toBeUndefined();
    expect(consumePendingNoticeFocus('cloud/s', 'question')).toBe(ref.id);
    expect(consumePendingNoticeFocus('cloud/s', 'question')).toBeUndefined();
  });

  it('dedupes by event key, keeps the newest five, and dismisses by id', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeInAppNotices(listener);
    const first = pushInAppNotice({ eventKey: 'e0', title: 'zero' });
    expect(pushInAppNotice({ eventKey: 'e0', title: 'again' })).toBeUndefined();
    for (let index = 1; index <= 5; index++) pushInAppNotice({ eventKey: `e${index}`, title: String(index) });
    expect(getInAppNoticeState().notices.map(({ eventKey }) => eventKey)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    dismissInAppNotice(first!);
    const calls = listener.mock.calls.length;
    dismissInAppNotice('missing');
    expect(listener).toHaveBeenCalledTimes(calls);
    unsubscribe();
  });

  it('forgets the oldest event key past the dedupe limit', () => {
    for (let index = 0; index <= 128; index++) pushInAppNotice({ eventKey: `k${index}`, title: 't' });
    expect(pushInAppNotice({ eventKey: 'k0', title: 'returns' })).toEqual(expect.any(String));
  });

  it('recalls only idle notices of the matching session and ref', () => {
    const idle = (sessionId: string | undefined, id: string) =>
      pushInAppNotice({
        eventKey: `${sessionId}:${id}`,
        title: id,
        ...(sessionId === undefined ? {} : { sessionId }),
        ref: { kind: PO_IDLE_FEEDBACK_REF_KIND, id },
      });
    idle('s', 'one');
    idle('s', 'two');
    idle(undefined, 'three');
    pushInAppNotice({ eventKey: 'q', title: 'question', sessionId: 's', ref: { kind: 'feedback', id: 'one' } });
    dismissIdleInAppNotices((id) => id === 's', 'one');
    expect(getInAppNoticeState().notices.map(({ title }) => title)).toEqual(['two', 'three', 'question']);
    dismissIdleInAppNotices((id) => id === 's');
    expect(getInAppNoticeState().notices.map(({ title }) => title)).toEqual(['three', 'question']);
  });

  it('announces status toasts with and without a body', () => {
    announceStatusToast('Saved');
    announceStatusToast('Failed', 'Try again', 'error');
    expect(getInAppNoticeState().notices).toMatchObject([
      { title: 'Saved', tone: 'ok' },
      { title: 'Failed', body: 'Try again', tone: 'error' },
    ]);
    expect(getInAppNoticeState().notices[0]).not.toHaveProperty('body');
  });

  it('routes navigation and consumes pending focus only for its session and kind', () => {
    const handler = vi.fn();
    setNoticeNavigationHandler(handler);
    navigateFromNotice({ sessionId: 's', ref: { kind: 'approval', id: 'a1' } });
    expect(handler).toHaveBeenCalledOnce();
    expect(peekPendingNoticeFocus('other')).toBeNull();
    expect(peekPendingNoticeFocus('s')).toMatchObject({ sessionId: 's' });
    expect(consumePendingNoticeFocus('other', 'approval')).toBeUndefined();
    expect(consumePendingNoticeFocus('s', 'feedback')).toBeUndefined();
    expect(consumePendingDestination('s')).toBeUndefined();
    expect(consumePendingNoticeFocus('s', 'approval')).toBe('a1');
    expect(getInAppNoticeState().pendingFocus).toBeNull();

    setPendingNoticeFocus({ sessionId: 's', destination: '/plan' });
    expect(consumePendingDestination('other')).toBeUndefined();
    expect(consumePendingDestination('s')).toBe('/plan');
    expect(consumePendingDestination('s')).toBeUndefined();
  });

  it('clears pending focus for any session or only the named one', () => {
    clearPendingNoticeFocus();
    setPendingNoticeFocus({ sessionId: 's' });
    clearPendingNoticeFocus('other');
    expect(getInAppNoticeState().pendingFocus).not.toBeNull();
    clearPendingNoticeFocus('s');
    expect(getInAppNoticeState().pendingFocus).toBeNull();
    setPendingNoticeFocus({ sessionId: 's' });
    clearPendingNoticeFocus();
    expect(getInAppNoticeState().pendingFocus).toBeNull();
  });

  it('reports a target visible only while its exact card is registered', () => {
    expect(isNoticeTargetVisible('s', { kind: 'approval' })).toBe(false);
    registerVisibleNoticeTarget('card', { sessionId: 's', kind: 'approval', id: 'a1' });
    expect(isNoticeTargetVisible('s', { kind: 'approval', id: 'a1' })).toBe(true);
    expect(isNoticeTargetVisible('s', { kind: 'approval', id: 'a2' })).toBe(false);
    expect(isNoticeTargetVisible('other', { kind: 'approval', id: 'a1' })).toBe(false);
    registerVisibleNoticeTarget('card', null);
    expect(isNoticeTargetVisible('s', { kind: 'approval', id: 'a1' })).toBe(false);
  });

  it('accepts group-declared ref kinds in focus, destination, and visible-target clearing', () => {
    const ref = { kind: 'review', id: 'esc-1' };
    pushInAppNotice({ eventKey: 'rev-1', sessionId: 's', title: 'Review needs you', ref });
    expect(getInAppNoticeState().notices).toHaveLength(1);

    // Registering the visible target clears the matching in-app notice and suppresses duplicates.
    registerVisibleNoticeTarget('review-tab', { sessionId: 's', kind: 'review', id: 'esc-1' });
    expect(getInAppNoticeState().notices).toHaveLength(0);
    expect(pushInAppNotice({ eventKey: 'rev-2', sessionId: 's', title: 'Review needs you', ref })).toBeUndefined();
    registerVisibleNoticeTarget('review-tab', null);

    // consumePendingNoticeFocus accepts group-declared kinds while leaving built-in kinds untouched.
    setPendingNoticeFocus({ sessionId: 's', ref });
    expect(consumePendingNoticeFocus('s', 'approval')).toBeUndefined();
    expect(consumePendingNoticeFocus('s', 'feedback')).toBeUndefined();
    expect(consumePendingNoticeFocus('s', 'question')).toBeUndefined();
    expect(consumePendingNoticeFocus('s', 'review')).toBe('esc-1');
    expect(getInAppNoticeState().pendingFocus).toBeNull();

    // consumePendingDestination accepts group-declared allowedRefKinds, never stealing approval/feedback.
    setPendingNoticeFocus({ sessionId: 's', destination: 'review', ref });
    expect(consumePendingDestination('s')).toBeUndefined();
    expect(consumePendingDestination('s', ['other'])).toBeUndefined();
    expect(consumePendingDestination('s', ['review'])).toBe('review');
    expect(getInAppNoticeState().pendingFocus).toBeNull();

    setPendingNoticeFocus({ sessionId: 's', destination: 'approval', ref: { kind: 'approval', id: 'ap-1' } });
    expect(consumePendingDestination('s', ['review'])).toBeUndefined();
    expect(consumePendingNoticeFocus('s', 'approval')).toBe('ap-1');
  });
});
