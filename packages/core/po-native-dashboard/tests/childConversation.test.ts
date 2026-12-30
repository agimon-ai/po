import type {
  ChildGuidanceSendOutcome,
  NativeTemplateChildConversationProps,
  SessionLiveStatus,
} from '@agimon-ai/po-core/native';
import { threadStoreKey } from '@agimon-ai/po-web-dashboard/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import viLocale from '../locales/vi.json';
import zhLocale from '../locales/zh-CN.json';
import { childDraftStore as drafts, type ChildDraftScope } from '../src/components/childDraftStore';
import { nativeSlotProps } from '../src/components/slotProps';
import { childAccess, childTranscriptIdentity } from '../src/screens/childAuthority';

const live: SessionLiveStatus = {
  authorization: 'interactive',
  authGeneration: 'account',
  connection: 'connected',
  freshness: 'live',
};
const owner = 'host/owner';
const input: NativeTemplateChildConversationProps = {
  ownerSessionId: owner,
  foreground: true,
  ownerLiveStatus: live,
  childSourceLiveStatus: live,
  slotProps: nativeSlotProps(owner, {}, vi.fn(), undefined, { canInteract: true, ownerLiveStatus: live }),
  spec: { identity: { name: 'Planner', shortId: '#8f21' }, source: { kind: 'thread', threadId: 'run' } },
};
const scope: ChildDraftScope = {
  ownerSessionId: owner,
  authGeneration: 'account',
  target: { hostId: 'host', kind: 'team-run', key: 'run' },
};
afterEach(() => drafts.clear());

describe('native child authority', () => {
  it('separates thread storage from media, and step storage from owner controls', () => {
    expect(childTranscriptIdentity(input)).toEqual({
      contentSessionId: owner,
      transcriptKey: threadStoreKey(owner, 'run'),
    });
    const step = {
      ...input,
      spec: {
        ...input.spec,
        source: { kind: 'session' as const, sessionId: 'host/step' },
        steer: {
          draftTarget: { kind: 'yaml-step' as const, hostId: 'host', key: 'generation' },
          placeholder: 'Guide step',
          send: vi.fn(),
        },
      },
    };
    expect(childTranscriptIdentity(step)).toEqual({ contentSessionId: 'host/step', transcriptKey: 'host/step' });
    expect(childAccess({ ...step, childSourceLiveStatus: { ...live, authorization: 'read-only' } }).interactive).toBe(
      true,
    );
    expect(
      childAccess({ ...step, spec: { ...step.spec, source: { kind: 'session', sessionId: 'foreign/step' } } }).readable,
    ).toBe(false);
  });
  it('requires explicit permission and current grants even after an action sheet opened', () => {
    let status: SessionLiveStatus | undefined = live;
    const props = {
      ...input,
      slotProps: nativeSlotProps(owner, {}, vi.fn(), undefined, {
        canInteract: true,
        resolveSessionLiveStatus: () => status,
      }),
    };
    expect(childAccess(props)).toMatchObject({ interactive: true, readable: true });
    expect(childAccess({ ...props, foreground: false }).readable).toBe(false);
    expect(childAccess({ ...props, slotProps: undefined }).interactive).toBe(false);
    for (const authorization of ['read-only', 'cached-authorized'] as const) {
      status = { ...live, authorization };
      expect(childAccess(props)).toMatchObject({ interactive: false, readable: true });
    }
    status = { ...live, connection: 'offline' };
    expect(childAccess(props).interactive).toBe(false);
    status = { ...live, authGeneration: 'replacement' };
    expect(childAccess(props).readable).toBe(false);
    status = { ...live, authorization: 'denied' };
    expect(childAccess(props)).toMatchObject({ revoked: true, readable: false });
    status = undefined;
    expect(childAccess(props).readable).toBe(false);
  });
  it('keeps localized keys paired', () => {
    const keys = (obj: object) => Object.keys(obj).filter((k) => k.startsWith('nativeDashboard.child.'));
    expect(keys(viLocale)).toEqual(keys(zhLocale));
    expect(keys(viLocale).length).toBeGreaterThan(0);
  });
});

describe('scoped guidance', () => {
  it('isolates all five identity axes and purges old host generations', () => {
    drafts.edit(scope, 'first');
    for (const other of [
      { ...scope, authGeneration: 'other' },
      { ...scope, ownerSessionId: 'different' },
      ...[{ hostId: 'different' }, { kind: 'yaml-step' as const }, { key: 'other' }].map((change) => ({
        ...scope,
        target: { ...scope.target, ...change },
      })),
    ])
      expect(drafts.read(other).text).toBe('');
    drafts.retainGeneration('host', 'other');
    expect(drafts.read(scope).text).toBe('');
    drafts.edit(scope, 'second');
    drafts.clearHost('host');
    expect(drafts.read(scope).text).toBe('');
  });
  it('does not dispatch twice, auto-replay or lose an uncertain send', async () => {
    drafts.edit(scope, 'check');
    const send = vi.fn(async () => {
      throw new Error('lost receipt');
    });
    await Promise.all([drafts.send(scope, send, 'unknown'), drafts.send(scope, send, 'unknown')]);
    expect(drafts.read(scope)).toMatchObject({ text: '', submitted: 'check', outcome: { status: 'unconfirmed' } });
    drafts.edit(scope, 'other');
    await drafts.send(scope, send, 'unknown');
    expect(send).toHaveBeenCalledOnce();
    drafts.dismiss(scope, true);
    expect(drafts.read(scope)).toEqual({ text: 'check' });
    await drafts.send(scope, async () => ({ status: 'unconfirmed', notice: 'check first' }), 'unknown');
    drafts.dismiss(scope);
    expect(drafts.read(scope)).toEqual({ text: '' });
  });
  it('will not resurrect a purged draft after an in-flight send', async () => {
    drafts.edit(scope, 'private');
    const flight = drafts.send(scope, async () => ({ status: 'unconfirmed', notice: 'unknown' }), 'unknown');
    drafts.clearOwner(owner);
    await flight;
    expect(drafts.read(scope)).toEqual({ text: '' });
  });
  it('retains refusals, fences stale targets and clears only confirmed deliveries', async () => {
    for (const outcome of [
      { status: 'rejected', error: 'busy' },
      { status: 'unavailable', reason: 'gone' },
      { status: 'conflict', error: 'changed', code: 'generation_changed', requiresRefresh: true },
      { status: 'delivered' },
      { status: 'resumed-on-legacy-server', notice: 'resumed' },
    ] satisfies ChildGuidanceSendOutcome[]) {
      drafts.clear();
      drafts.edit(scope, 'text');
      await drafts.send(scope, async () => outcome, 'unknown');
      expect(drafts.read(scope).text).toBe(
        ['delivered', 'resumed-on-legacy-server'].includes(outcome.status) ? '' : 'text',
      );
      if (outcome.status === 'conflict') {
        const send = vi.fn();
        await drafts.send(scope, send, 'unknown');
        expect(send).not.toHaveBeenCalled();
      }
    }
  });
});
