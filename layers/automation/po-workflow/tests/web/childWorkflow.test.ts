import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import {
  resolveWorkflowTab,
  workflowAgentTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/DynamicWorkflowPanel';
import {
  guidance,
  refusalCode,
  dispatchRecovery,
  stepSpec,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/childWorkflow';
import { childRequest, dynamicSpec } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicChild';
import {
  ownedSnapshot,
  qualifyForOwningHost,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowState';
import { dynamicWorkflows } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowStore';
import { running } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/workflowDock.fixtures';
const t = (_k: string, msg: string, vars?: Readonly<Record<string, string | number>>) =>
  msg.replace('{owner}', String(vars?.owner));
const live = {
  authorization: 'interactive',
  connection: 'connected',
  freshness: 'live',
  authGeneration: 'one',
} as const;
const owner = 'workflow-dock';
const run = { ...running, runId: 'gen', ownerSessionId: owner };
const props = {
  ...slotPropsFixture({ sessionId: owner }).props,
  ownerLiveStatus: live,
  resolveSessionLiveStatus: () => live,
  canInteract: true,
};
const snapshot = {
  version: 1 as const,
  revision: 1,
  sessionId: owner,
  runs: [],
  unlinkedAgents: [{ runId: 'child', session: true as const, status: 'running' as const }],
};
describe('workflow child safety', () => {
  it.each(['step_changed', 'generation_changed', 'not_owner_session', 'not_agent_step'])(
    'accepts only pre-dispatch 409 %s',
    async (code) => {
      const send = vi.fn(async () => ({ error: 'changed', code: refusalCode(409, { code }) }));
      expect(await guidance(send, t)).toMatchObject({ status: 'conflict', requiresRefresh: true, code });
      expect(send).toHaveBeenCalledOnce();
      expect(refusalCode(500, { code })).toBeUndefined();
    },
  );
  it('does not infer refusal from message, malformed, legacy or thrown results', async () => {
    for (const body of [null, {}, 'step_changed', { code: 'run_busy' }, { code: 42 }])
      expect(await guidance(async () => ({ error: 'step_changed', code: refusalCode(409, body) }), t)).toMatchObject({
        status: 'unconfirmed',
      });
    const send = vi.fn(async () => {
      throw new Error('accepted then disconnected');
    });
    expect(await guidance(send, t)).toMatchObject({ status: 'unconfirmed' });
    expect(send).toHaveBeenCalledOnce();
  });
  it('fences drafts and sends by generation, checking owner authority independently of step read permission', async () => {
    let revoked = false;
    const send = vi.fn(async () => ({ result: { delivered: true as const } }));
    const spec = (ownerLiveStatus = live) =>
      stepSpec(
        {
          ...props,
          ownerLiveStatus,
          resolveSessionLiveStatus: (id) =>
            id === owner ? ownerLiveStatus : { ...live, authorization: revoked ? 'denied' : 'read-only' },
        },
        'step',
        run,
        () => run,
        'Build',
        '#step',
        'footer',
        send,
        vi.fn(),
        t,
      );
    const steer = spec().steer!;
    expect(JSON.parse(steer.draftTarget.key)).toEqual([run.workspace, run.routeKey ?? run.runKey, 'gen', 'step']);
    expect(await steer.send('check')).toEqual({ status: 'delivered' });
    expect(send).toHaveBeenCalledWith('check', 'gen');
    revoked = true;
    expect(await steer.send('again')).toMatchObject({ status: 'unavailable' });
    expect(send).toHaveBeenCalledOnce();
    expect(spec().steer).toBeUndefined();
    expect(spec().footer).toBeUndefined();
  });
  it('does not dispatch recovery to a launcher, unavailable owner, or stale session', () => {
    const sendSessionFrame = vi.fn();
    const slot = { ...props, sendSessionFrame };
    for (const r of [
      { ...run, ownerSessionId: 'other' },
      { ...run, ownerSessionId: undefined },
      { ...run, ownerLive: false },
      { ...run, canControl: false },
    ])
      dispatchRecovery(r, slot, t);
    dispatchRecovery(run, { ...slot, ownerLiveStatus: { ...live, freshness: 'stale' } }, t);
    expect(sendSessionFrame).not.toHaveBeenCalled();
    expect(dispatchRecovery(run, slot, t)).toBe('Recovery prompt dispatched to workflow-dock');
    expect(sendSessionFrame).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ type: 'prompt' }));
  });
  it('qualifies identical local children independently and quarantines foreign frames', () => {
    const a = '11111111-1111-1111-1111-111111111111',
      b = '22222222-2222-2222-2222-222222222222';
    expect(qualifyForOwningHost(a + '/child', b)).toBeUndefined();
    for (const host of [a, b])
      expect(ownedSnapshot(host + '/' + owner, snapshot)?.unlinkedAgents?.[0]?.runId).toBe(host + '/child');
    expect(
      ownedSnapshot(a + '/' + owner, {
        ...snapshot,
        unlinkedAgents: [{ ...snapshot.unlinkedAgents[0]!, runId: b + '/child' }],
      }),
    ).toBeUndefined();
  });
  it('resolves late snapshots, distinguishes source kinds, releases on cancellation and rejects denied reads', async () => {
    dynamicWorkflows.reset();
    const controller = new AbortController();
    const release = vi.fn();
    const context = {
      signal: controller.signal,
      sessionId: owner,
      slotProps: { ...props, holdSessionChannels: () => release },
    };
    const request = childRequest('child', true);
    const pending = resolveWorkflowTab(request, context);
    dynamicWorkflows.update(owner, () => snapshot);
    expect(await pending).toMatchObject({
      status: 'resolved',
      tab: { id: 'dynamic-workflow-agent-session-child', presentation: 'childConversation', retainComposer: false },
    });
    expect(release).toHaveBeenCalledOnce();
    expect(workflowAgentTab('child').id).not.toEqual(workflowAgentTab('child', true).id);
    expect(await resolveWorkflowTab(childRequest('child'), context)).toMatchObject({ status: 'stale-generation' });
    expect(await resolveWorkflowTab(childRequest('gone'), context)).toMatchObject({ status: 'unavailable' });
    expect(
      await resolveWorkflowTab(request, {
        ...context,
        slotProps: { ...props, resolveSessionLiveStatus: () => ({ ...live, authorization: 'denied' }) },
      }),
    ).toMatchObject({ status: 'denied' });
    dynamicWorkflows.reset();
    const cancelled = resolveWorkflowTab(request, context);
    controller.abort();
    expect(await cancelled).toMatchObject({ status: 'unavailable' });
    expect(release).toHaveBeenCalledTimes(2);
  });
  it('only offers full session navigation for verified session children, never a composer', () => {
    const openSession = vi.fn();
    const spec = dynamicSpec({ ...props, openSession }, snapshot, 'child', true, '#chil', vi.fn(), t);
    expect(spec.steer).toBeUndefined();
    spec.primaryAction?.onPress();
    expect(openSession).toHaveBeenCalledWith('child');
    expect(
      dynamicSpec({ ...props, openSession }, snapshot, 'child', undefined, '#chil', vi.fn(), t).primaryAction,
    ).toBeUndefined();
  });
});

describe('retained YAML step callbacks', () => {
  it.each([
    'owner stale',
    'owner read-only',
    'step offline',
    'step cached',
    'step unknown',
    'account changed',
    'generation replaced',
    'control revoked',
    'owner changed',
    'run missing',
  ])('refuses guidance after %s', async (change) => {
    let current: typeof run | undefined = run;
    let ownerNow: typeof props.ownerLiveStatus | import('@agimon-ai/po-core/web').SessionLiveStatus = live;
    let stepNow: import('@agimon-ai/po-core/web').SessionLiveStatus = { ...live, authorization: 'read-only' };
    const send = vi.fn(async () => ({ result: { delivered: true as const } }));
    const openSession = vi.fn();
    const render = () =>
      stepSpec(
        { ...props, openSession, resolveSessionLiveStatus: (id) => (id === owner ? ownerNow : stepNow) },
        'step',
        run,
        () => current,
        'Build',
        '#step',
        'footer',
        send,
        vi.fn(),
        t,
      );
    const initial = render();
    expect(initial.steer).toBeDefined();
    switch (change) {
      case 'owner stale':
        ownerNow = { ...live, freshness: 'stale' };
        break;
      case 'owner read-only':
        ownerNow = { ...live, authorization: 'read-only' };
        break;
      case 'step offline':
        stepNow = { ...stepNow, connection: 'offline' };
        break;
      case 'step cached':
        stepNow = { ...stepNow, authorization: 'cached-authorized' };
        break;
      case 'step unknown':
        stepNow = { ...stepNow, authorization: 'unknown' };
        break;
      case 'account changed':
        stepNow = ownerNow = { ...live, authGeneration: 'two' };
        break;
      case 'generation replaced':
        current = { ...run, runId: 'new' };
        break;
      case 'control revoked':
        current = { ...run, canControl: false };
        break;
      case 'owner changed':
        current = { ...run, ownerSessionId: 'launcher' };
        break;
      case 'run missing':
        current = undefined;
        break;
    }
    expect(render().steer).toBeUndefined();
    expect(await initial.steer!.send('do not deliver')).toMatchObject({ status: 'unavailable' });
    expect(send).not.toHaveBeenCalled();
    if (change === 'step unknown' || change === 'account changed') {
      initial.primaryAction?.onPress();
      expect(openSession).not.toHaveBeenCalled();
      expect(render().footer).toBeUndefined();
    } else expect(render().footer).toBe('footer');
  });
});
