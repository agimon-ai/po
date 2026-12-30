import { describe, expect, it } from 'vitest';

import { createVoiceSettingsSection } from '../src/extensions/(frontend)/_lib/voiceSettings';
import {
  deriveLiveVoicePresentation,
  voiceActivityView,
} from '../src/extensions/workspaces/sessions/(frontend)/fill/_lib/voiceActivityView';

describe('reading the voice status line', () => {
  it('says nothing is listening when the session reports nothing', () => {
    for (const quiet of [undefined, '', '   ']) {
      const view = voiceActivityView(quiet);
      expect(view).toMatchObject({ mode: 'off', phase: 'idle', active: false });
      expect(view.label).toBe('not listening');
    }
  });

  it('names each autonomous phase, and marks the ones that want a person', () => {
    expect(voiceActivityView('voice auto: listening')).toMatchObject({
      mode: 'auto',
      phase: 'listening',
      label: 'listening',
      tone: 'live',
      active: true,
    });
    expect(voiceActivityView('voice auto: hearing speech')).toMatchObject({ phase: 'hearing', tone: 'live' });
    expect(voiceActivityView('voice auto: processing while listening')).toMatchObject({
      phase: 'processing',
      label: 'transcribing',
    });
    expect(voiceActivityView('voice auto: narrating and listening')).toMatchObject({ phase: 'narrating' });
    // These two are blocked on the reader, so they read as attention, not activity.
    expect(voiceActivityView('voice auto: confirmation needed')).toMatchObject({
      phase: 'confirming',
      tone: 'attention',
    });
    expect(voiceActivityView('voice auto: waiting for keyboard input')).toMatchObject({
      phase: 'waiting',
      tone: 'attention',
    });
    expect(voiceActivityView('voice auto: draining')).toMatchObject({ phase: 'draining', tone: 'attention' });
    expect(voiceActivityView('voice auto: composing, listening')).toMatchObject({
      phase: 'composing',
      label: 'composing prompt',
      tone: 'attention',
    });
    expect(voiceActivityView('voice auto: sending composed prompt')).toMatchObject({
      phase: 'sending',
      label: 'sending draft',
      tone: 'live',
    });
  });

  it('reports microphone mute independently from autonomous narration', () => {
    expect(voiceActivityView('voice auto: microphone muted')).toMatchObject({
      mode: 'auto',
      phase: 'muted',
      active: false,
      microphoneMuted: true,
    });
    expect(voiceActivityView('voice auto: narrating, microphone muted')).toMatchObject({
      phase: 'narrating',
      active: true,
      microphoneMuted: true,
    });
    expect(voiceActivityView('voice auto: listening').microphoneMuted).toBe(false);
  });

  it('reads a manual recording through its spinner, and keeps the elapsed time', () => {
    const recording = voiceActivityView('⣻ voice: recording 1:07');
    expect(recording).toMatchObject({ mode: 'manual', phase: 'recording', tone: 'attention', active: true });
    // The clock is the one number worth showing while a microphone is open.
    expect(recording.elapsed).toBe('1:07');

    const transcribing = voiceActivityView('⣹ voice: transcribing');
    expect(transcribing).toMatchObject({ mode: 'manual', phase: 'transcribing', tone: 'live', elapsed: '' });
  });

  it('reads the Live route line as Live, not as an unfamiliar autonomous line', () => {
    expect(voiceActivityView('voice live: on')).toMatchObject({ mode: 'live', active: true, label: 'talking' });
  });

  it('shows an unfamiliar line as the session wrote it rather than hiding it', () => {
    const view = voiceActivityView('voice auto: rehearsing');
    expect(view.label).toBe('rehearsing');
    expect(view.active).toBe(true);
  });
});

it('localizes presentation after matching the unchanged voice protocol', () => {
  const view = voiceActivityView('voice auto: hearing speech', (key, fallback) =>
    key === 'voice.ui.hearingYou' ? '正在听你说话' : fallback,
  );
  expect(view).toMatchObject({ mode: 'auto', phase: 'hearing', label: '正在听你说话', active: true });
  expect(voiceActivityView('provider diagnostic: keep raw').label).toBe('provider diagnostic: keep raw');
});

describe('deriveLiveVoicePresentation', () => {
  it('never maps missing realtime state to connected', () => {
    const result = deriveLiveVoicePresentation({
      viewedSessionId: 'session-a',
      routeOwnerSessionId: 'session-a',
      routeReportsLive: true,
      browserState: { sessionId: null, phase: 'connected' },
    });
    expect(result.media).toBe('connecting');
    expect(result.ownership).toBe('this-session');
    expect(result.delegation).toBe('idle');
  });

  it('prevents host-global state from claiming ownership or leaking captions into another session', () => {
    const browserState = {
      sessionId: null,
      phase: 'connected' as const,
      realtime: { connection: 'connected' as const, listening: true, speaking: false, muted: false },
    };
    const captionState = {
      ownerSessionId: 'session-a',
      caption: 'Continue that',
      speaker: 'user' as const,
      delegation: 'working' as const,
    };
    const owner = deriveLiveVoicePresentation({
      viewedSessionId: 'session-a',
      routeOwnerSessionId: 'session-a',
      routeReportsLive: true,
      browserState,
      captionState,
    });
    expect(owner).toEqual({
      media: 'connected',
      speech: 'listening',
      delegation: 'working',
      ownership: 'this-session',
      sessionId: 'session-a',
      caption: 'Continue that',
    });

    const other = deriveLiveVoicePresentation({
      viewedSessionId: 'session-b',
      routeOwnerSessionId: 'session-a',
      routeReportsLive: false,
      browserState,
      captionState,
    });
    expect(other).toEqual({
      media: 'connected',
      speech: 'listening',
      delegation: 'idle',
      ownership: 'other-session',
    });
    expect('caption' in other).toBe(false);
  });

  it('separates conflict and transferring states', () => {
    const conflict = deriveLiveVoicePresentation({
      viewedSessionId: 'session-a',
      routeOwnerSessionId: 'session-a',
      routeReportsLive: true,
      browserState: { sessionId: 'session-a', phase: 'conflict' },
    });
    expect(conflict.media).toBe('unavailable');
    expect(conflict.ownership).toBe('other-device');

    const transferring = deriveLiveVoicePresentation({
      viewedSessionId: 'session-b',
      routeOwnerSessionId: 'session-a',
      routeReportsLive: false,
      transferring: true,
    });
    expect(transferring.ownership).toBe('transferring');
  });
});

it('reads translated settings labels lazily without changing values or key paths', () => {
  let chinese = false;
  const section = createVoiceSettingsSection((key, fallback) =>
    chinese && key === 'voice.ui.newSessionsStartWith' ? '新会话默认使用' : fallback,
  );
  const mode = section.fields.find((field) => field.id === 'mode')!;
  expect(mode.label).toBe('New sessions start with');
  chinese = true;
  expect(mode.label).toBe('新会话默认使用');
  expect(mode.keyPath).toEqual(['voice', 'mode']);
  expect(mode.options?.map((option) => option.value)).toEqual(['live', 'legacy']);
});
