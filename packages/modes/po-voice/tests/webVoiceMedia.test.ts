import { readFile } from 'node:fs/promises';

import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import {
  renderPlugin,
  slotPropsFixture as baseSlotPropsFixture,
  toolMessagePropsFixture,
} from '@agimon-ai/po-web-dashboard/testing';
import { bindClientMetadata } from '@agimon-ai/po-web-security/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  activeVoiceSession,
  voiceGlobalActivitySource,
  voiceMediaBrowserState,
  replySession,
  voiceMediaPageRuntime,
  voiceRealtimeBrowserControls,
  voiceSwitchPending,
  voiceMediaWakes,
  voiceOwnershipChannel,
  waitForVoiceMediaWake,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';
import { voiceMicrophone } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMicrophoneStore';
import { SpokenRepliesMenuItem } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/SpokenRepliesMenuItem';
import { VoiceActivityCard } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard';
import { VoiceActivitySection } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivitySection';
import { VoiceComposerAction } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceComposerAction';
import {
  microphoneOptions,
  VoiceMicrophoneDialog,
} from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceMicrophoneDialog';
import { voiceActivityView } from '../src/extensions/workspaces/sessions/(frontend)/fill/_lib/voiceActivityView';
import { browserVoiceMediaClientId } from '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaIdentity';
import { VoiceToolMessage } from '../src/extensions/workspaces/sessions/(frontend)/tool/_components/VoiceToolMessage';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION } from '../src/types/voiceOwnership';

function slotPropsFixture(options: Parameters<typeof baseSlotPropsFixture>[0] = {}) {
  const fixture = baseSlotPropsFixture(options);
  fixture.props.registeredModes = ['voice-auto'];
  return fixture;
}

let unbindMetadata: (() => void) | undefined;
beforeEach(() => {
  unbindMetadata = bindClientMetadata(() =>
    encodePoClientMetadata({
      version: 1,
      deviceId: 'device-a',
      instanceId: 'tab-a',
      clientKind: 'web',
      deviceName: 'A',
      nameUpdatedAt: 0,
    }),
  );
});

afterEach(() => {
  unbindMetadata?.();
  activeVoiceSession.reset();
  voiceMediaBrowserState.reset();
  voiceRealtimeBrowserControls.reset();
  voiceSwitchPending.reset();
  voiceMediaWakes.reset();
  voiceMicrophone.reset();
});

describe('browser voice media', () => {
  it('reuses page voice state across independently evaluated session compositions', async () => {
    vi.resetModules();
    const first = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore');
    vi.resetModules();
    const second = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore');

    expect(second.activeVoiceSession).toBe(first.activeVoiceSession);
    expect(second.voiceMediaBrowserState).toBe(first.voiceMediaBrowserState);
    expect(second.voiceRealtimeBrowserControls).toBe(first.voiceRealtimeBrowserControls);
    expect(second.voiceMediaWakes).toBe(first.voiceMediaWakes);

    first.activeVoiceSession.reset();
    first.voiceMediaBrowserState.reset();
    first.voiceRealtimeBrowserControls.reset();
    first.voiceMediaWakes.reset();
  });
  it('publishes both controls and page-lifetime media channels', async () => {
    const source = (
      await Promise.all(
        [
          'channel/voice-media-wake.web.ts',
          'channel/voice-ownership.web.ts',
          'fill/Voice.composer-actions.web.tsx',
          'fill/Voice.overlay.web.tsx',
          'leader/toggle.web.ts',
          'lifecycle/start.web.ts',
        ].map((file) =>
          readFile(new URL(`../src/extensions/workspaces/sessions/(frontend)/${file}`, import.meta.url), 'utf8'),
        ),
      )
    ).join('\n');

    expect(source).toContain('voiceMediaWakeChannel');
    expect(source).toContain('voiceOwnershipChannel');
    expect(source).toContain('startVoiceMediaRuntime');
    expect(source).not.toContain('voice-media-runtime');
    expect(source).toContain("id: 'voice'");
    expect(source).toContain("slot: 'overlay'");
    expect(source).not.toContain("id: 'voice.capture'");
    expect(source).not.toContain("command: 'voice'");
    expect(source).toContain("id: 'voice.toggle'");
    expect(source).toContain("command: 'mode voice-auto'");
    const runtimeSource = await readFile(
      new URL(
        '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_components/VoiceMediaRuntime.tsx',
        import.meta.url,
      ),
      'utf8',
    );
    expect(runtimeSource).toContain('this.device.armUserGesture()');
  });

  it('does not classify autonomous voice capture as background work', async () => {
    const source = await readFile(
      new URL('../src/extensions/workspaces/sessions/(frontend)/activity-group/voice.web.ts', import.meta.url),
      'utf8',
    );

    expect(source).toContain('marksBackgroundWork: false');
  });

  it('presents narration as readable conversational output', async () => {
    const source = await readFile(
      new URL('../src/extensions/workspaces/sessions/(frontend)/tool/narrate.web.tsx', import.meta.url),
      'utf8',
    );
    const rendered = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'narrate',
        args: { text: 'The migration is complete.' },
        running: false,
      }).props,
    );

    expect(source).toContain('tools: [VOICE_NARRATE_TOOL]');
    expect(source).toContain("timelinePresentation: 'message'");
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="narration-message"');
    expect(rendered.html).toContain('aria-label="narration"');
    expect(rendered.html).toContain('The migration is complete.');
    expect(rendered.html).not.toContain('data-slot="message-item"');
  });

  it('keeps narration state readable without changing facade calls into messages', () => {
    const playing = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'narrate',
        args: { text: 'Still working.' },
        running: true,
      }).props,
    );
    const failed = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'narrate',
        args: {},
        running: false,
        isError: true,
      }).props,
    );
    const facade = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'describe_voice_tools',
        args: { names: ['mode'] },
        running: false,
        result: {
          content: [{ type: 'text', text: 'Catalog ready.' }],
          details: null,
        },
      }).props,
    );
    const batch = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'use_voice_tools',
        args: { calls: [{ name: 'one' }, { name: 'two' }] },
        running: false,
      }).props,
    );
    const idleFacade = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'describe_voice_tools',
        running: false,
      }).props,
    );
    const runningFacade = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'describe_voice_tools',
        running: true,
      }).props,
    );
    const failedFacade = renderPlugin(
      VoiceToolMessage,
      toolMessagePropsFixture({
        toolName: 'describe_voice_tools',
        running: false,
        isError: true,
      }).props,
    );

    expect(playing.html).toContain('data-narration-state="playing"');
    expect(failed.html).toContain('data-narration-state="failed"');
    expect(failed.html).toContain('Narration unavailable.');
    expect(facade.html).toContain('data-slot="message-item"');
    expect(facade.html).toContain('mode');
    expect(facade.html).toContain('Catalog ready.');
    expect(batch.html).toContain('2 capabilities');
    expect(idleFacade.html).toContain('discover');
    expect(runningFacade.html).toContain('running');
    expect(failedFacade.html).toContain('Failed');
  });

  it('keeps the server-selected session in one reactive page-wide store', () => {
    const published: Array<string | null> = [];
    const subscription = activeVoiceSession.store.subscribe(() => published.push(activeVoiceSession.store.state));
    const payload = {
      type: 'browser-media-session',
      deviceId: 'device-a',
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      activeSessionId: 'session-b',
    } as const;

    expect(voiceOwnershipChannel.parse(payload)).toEqual(payload);
    expect(voiceOwnershipChannel.parse(null)).toBeNull();
    voiceOwnershipChannel.apply('session-a', payload);
    voiceOwnershipChannel.apply('session-b', payload);
    voiceOwnershipChannel.drop('session-a');
    expect(activeVoiceSession.store.state).toBe('session-b');
    voiceOwnershipChannel.drop('session-b');

    expect(activeVoiceSession.store.state).toBeNull();
    expect(published).toEqual(['session-b', null]);
    subscription.unsubscribe();
  });

  it('releases media wake listeners on abort and timeout', async () => {
    const aborted = new AbortController();
    const abortWait = waitForVoiceMediaWake('session-a', 'event-a', 0, 100, aborted.signal);
    aborted.abort();
    await expect(abortWait).resolves.toBeUndefined();

    await expect(
      waitForVoiceMediaWake('session-a', 'event-a', 0, 1, new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it('identifies a sealed remote controller when it claims the session media lease', async () => {
    const source = await readFile(
      new URL(
        '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/clientMediaTransport.ts',
        import.meta.url,
      ),
      'utf8',
    );

    expect(source).toContain("const controlLocation = browserTransport.active() ? 'remote' : 'local'");
    expect(source).toContain('this.controlLocation = controlLocation');
  });

  it('keeps the iOS Web Audio capture graph live without audible microphone feedback', async () => {
    const source = await readFile(
      new URL('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaDevice.ts', import.meta.url),
      'utf8',
    );

    expect(source).toContain("import browserCaptureWorkletUrl from './browserCaptureWorklet.js?url'");
    expect(source).toContain('audioWorklet.addModule(browserCaptureWorkletUrl)');
    expect(source).toContain('const SILENT_OUTPUT_GAIN = 1e-8');
    expect(source).toContain('muted.gain.value = SILENT_OUTPUT_GAIN');
  });

  it('fills the composer action with manual recording and blocks it during autonomous voice', async () => {
    const source = await readFile(
      new URL(
        '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceComposerAction.tsx',
        import.meta.url,
      ),
      'utf8',
    );

    expect(source).toContain('data-testid="composer-voice-action"');
    // A failure floats in a popover so it never widens the row and pushes Send off it.
    expect(source).toMatch(/<PopoverContent[^>]*data-testid="composer-voice-error"/u);
    expect(source).not.toContain('<span role="alert"');
    expect(source).toMatch(/new ManualComposerRecorder\(\s*appendComposerDraft/u);
    expect(source).toContain('manualRecorder.toggle(sessionId)');
    expect(source).toContain('sessionId === null || autonomous');
    expect(source).toContain('manual voice is unavailable while autonomous voice is active');
    expect(source).toContain('manualRecorder.dispose()');
    expect(source).not.toContain('sendSessionFrame');
    expect(source).not.toContain('/mode voice-auto deactivate');
    // The composer no longer knows a device exists; it records on whatever the client is on.
    expect(source).not.toContain('voice-microphone-picker');
    expect(source).not.toContain('voiceMicrophoneStore');
    expect(source).not.toContain('startManualBrowserRecording');
  });

  it('disables dictation without claiming to listen while Voice waits for media', () => {
    const { props } = slotPropsFixture({ sessionId: 's1', statuses: {} });
    props.activeModes = ['voice'];
    const { html } = renderPlugin(VoiceComposerAction, props);
    expect(html).toContain('data-voice-mode="auto"');
    expect(html).toContain('disabled');
    expect(html).not.toContain('data-voice-wave');
  });

  it('leaves autonomous controls to the dock and restores dictation when idle', () => {
    const { props } = slotPropsFixture({ sessionId: 's1', statuses: {} });
    props.externalVoiceControls = true;
    const render = () => renderPlugin(VoiceComposerAction, props).html;
    props.activeModes = ['voice'];
    expect(render()).toBe('');
    props.activeModes = [];
    for (const status of ['voice auto: listening', 'voice auto: microphone muted', 'voice live: on']) {
      props.statuses = { 'po-voice': status };
      expect(render()).toBe('');
    }
    props.statuses = {};
    expect(render()).toContain('start voice recording');
  });

  it('keeps muted waves static and suppresses stale listening indicators', () => {
    const render = (status: string) =>
      renderPlugin(VoiceComposerAction, slotPropsFixture({ sessionId: 's1', statuses: { 'po-voice': status } }).props)
        .html;
    const muted = render('voice auto: narrating, microphone muted');
    expect(muted).toContain('data-voice-wave="muted"');
    expect(muted).toContain('aria-label="microphone muted"');
    expect(muted).not.toContain('animate-pulse');
    voiceMediaBrowserState.update(() => ({
      sessionId: 's1',
      phase: 'connecting',
    }));
    expect(render('voice auto: listening')).not.toContain('data-voice-wave');
    voiceMediaBrowserState.update(() => ({
      sessionId: 's2',
      phase: 'connected',
    }));
    expect(render('voice auto: listening')).not.toContain('data-voice-wave');
    voiceMediaBrowserState.reset();
    activeVoiceSession.update(() => 's2');
    expect(render('voice auto: listening')).not.toContain('data-voice-wave');
  });

  it('renders the manual record button as unavailable throughout autonomous capture', () => {
    for (const status of [
      'voice auto: starting',
      'voice auto: listening',
      'voice auto: hearing speech',
      'voice auto: composing, listening',
      'voice auto: narrating and listening',
    ]) {
      const rendered = renderPlugin(VoiceComposerAction, slotPropsFixture({ statuses: { 'po-voice': status } }).props);
      expect(rendered.error).toBeUndefined();
      if (status === 'voice auto: starting') expect(rendered.html).not.toContain('data-voice-wave');
      else expect(rendered.html).toContain('data-voice-wave="listening"');
      expect(rendered.html).toContain('disabled=""');
    }

    const manual = renderPlugin(VoiceComposerAction, slotPropsFixture({ statuses: {} }).props);
    expect(manual.html).toContain('aria-label="start voice recording"');
    expect(manual.html).not.toContain('disabled=""');
    expect(manual.html).not.toContain('Voice microphone');
  });

  it('hides dictation until the real server catalog confirms Voice registration', () => {
    const props = baseSlotPropsFixture().props;
    expect(renderPlugin(VoiceComposerAction, props).html).toBe('');
    props.registeredModes = [];
    expect(renderPlugin(VoiceComposerAction, props).html).toBe('');
    props.registeredModes = ['voice-auto'];
    expect(renderPlugin(VoiceComposerAction, props).html).toContain('composer-voice-action');
  });

  // Radix portals dialog content out of the render tree, so `html` is empty either way.
  // These assert the component mounts in both states; the option labels are checked below.
  it('mounts the microphone dialog whether or not a capture is waiting', () => {
    const closed = renderPlugin(VoiceMicrophoneDialog, slotPropsFixture({}).props);
    expect(closed.error).toBeUndefined();

    voiceMicrophone.update(() => ({
      inputs: [
        {
          deviceId: 'built-in',
          groupId: 'internal',
          label: 'MacBook microphone',
        },
        { deviceId: 'usb', groupId: 'external', label: 'USB microphone' },
      ],
      choice: () => undefined,
    }));
    expect(renderPlugin(VoiceMicrophoneDialog, slotPropsFixture({}).props).error).toBeUndefined();
  });

  it('keeps two identically named inputs distinguishable', () => {
    expect(
      microphoneOptions([
        { deviceId: 'built-in', label: 'MacBook microphone' },
        { deviceId: 'usb', label: 'USB microphone' },
      ]),
    ).toEqual(['MacBook microphone', 'USB microphone']);

    expect(
      microphoneOptions([
        { deviceId: 'aaaaaa11', label: 'USB microphone' },
        { deviceId: 'bbbbbb22', label: 'USB microphone' },
      ]),
    ).toEqual(['USB microphone · aaaaaa', 'USB microphone · bbbbbb']);

    expect(microphoneOptions([{ deviceId: 'x', label: '' }])).toEqual(['Microphone']);
  });
  it('does not expose the session-backed manual recording control in the browser activity dock', async () => {
    const source = await readFile(
      new URL(
        '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivitySection.tsx',
        import.meta.url,
      ),
      'utf8',
    );

    expect(source).not.toContain("sendCommand('/voice')");
    expect(source).not.toContain('voice-recording-stop');
    // The dock must not send recording commands.
    expect(source).not.toMatch(/sendSessionFrame\s*\(/u);
    for (const status of ['', 'voice: recording 0:03']) {
      const dock = renderPlugin(
        VoiceActivitySection,
        slotPropsFixture({
          sessionId: 'session-a',
          statuses: { 'po-voice': status },
        }).props,
      );
      expect(dock.error).toBeUndefined();
      expect(dock.html).not.toContain('voice-recording-stop');
      expect(dock.html).not.toMatch(/(?:start|stop) voice recording/iu);
    }
  });

  it('keeps Live controls on its own session and offers an explicit move everywhere else', async () => {
    const idle = renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: 'session-a' }).props);
    expect(idle.error).toBeUndefined();
    expect(idle.html).toContain('data-voice-phase="idle"');
    expect(idle.html).not.toContain('start Live');
    expect(idle.html).not.toContain('voice-pick-live');

    // While Live is still connecting, no session claims it is elsewhere.
    voiceMediaBrowserState.update(() => ({
      sessionId: null,
      phase: 'connecting',
      realtime: {
        connection: 'connecting',
        listening: false,
        speaking: false,
        muted: false,
      },
    }));
    expect(renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: 'session-b' }).props).html).not.toContain(
      'voice-global-live-transfer',
    );

    voiceMediaBrowserState.update(() => ({
      sessionId: null,
      phase: 'connected',
      realtime: {
        connection: 'connected',
        listening: true,
        speaking: false,
        muted: false,
      },
    }));
    const elsewhere = renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: 'session-b' }).props).html;
    expect(elsewhere).toContain('live is talking in another session');
    expect(elsewhere).toContain('data-testid="voice-global-live-transfer"');
    expect(elsewhere).toContain('move Live here');
    expect(elsewhere).not.toContain('>mute<');
    expect(elsewhere).not.toContain('>End voice<');
    expect(elsewhere).toMatch(/role="radiogroup"[^>]*data-disabled=""/u);

    const holder = renderPlugin(
      VoiceActivitySection,
      slotPropsFixture({
        sessionId: 'session-a',
        statuses: { 'po-voice': 'voice live: on' },
      }).props,
    ).html;
    expect(holder).toContain('talking');
    expect(holder).toContain('>End voice<');
    expect(holder).not.toContain('voice-global-live-transfer');
    // The global fill has no session to move Live to; it keeps the controls.
    const global = renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: null }).props).html;
    expect(global).not.toContain('voice-global-live-transfer');
    expect(global).toContain('>End voice<');

    voiceMediaBrowserState.reset();
    activeVoiceSession.update(() => 'session-a');
    const dailyElsewhere = renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: 'session-b' }).props);
    expect(dailyElsewhere.includes('daily work is listening in another session')).toBe(true);
    expect(dailyElsewhere.html).toContain('data-testid="voice-daily-move"');
    expect(dailyElsewhere.includes('move daily work here')).toBe(true);

    const source = await readFile(
      new URL(
        '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivitySection.tsx',
        import.meta.url,
      ),
      'utf8',
    );
    expect(source).toContain('voice.host.liveControl({ body: { action } })');
    // Only the explicit move button transfers Live, and it names this session.
    expect(source.match(/action: 'transfer'/gu)).toHaveLength(1);
    expect(source).toContain("action: 'transfer', sessionId");
    expect(source).not.toContain('getUserMedia');
    expect(source).not.toContain('/voice-auto');
  });

  it('shows an accessible autonomous microphone toggle only while autonomous voice is applicable', () => {
    const active = renderPlugin(
      VoiceActivitySection,
      slotPropsFixture({ statuses: { 'po-voice': 'voice auto: listening' } }).props,
    );
    expect(active.html).toContain('data-testid="voice-autonomous-microphone-toggle"');
    expect(active.html).toContain('aria-label="mute autonomous voice microphone"');
    expect(active.html).toContain('data-testid="voice-end"');
    // The media capability has not arrived during this static render.
    expect(active.html).not.toContain('data-testid="voice-pick-live"');

    const muted = renderPlugin(
      VoiceActivitySection,
      slotPropsFixture({
        statuses: { 'po-voice': 'voice auto: microphone muted' },
      }).props,
    );
    expect(muted.html).toContain('aria-label="unmute autonomous voice microphone"');
    expect(muted.html).toContain('aria-pressed="true"');

    const manual = renderPlugin(
      VoiceActivitySection,
      slotPropsFixture({ statuses: { 'po-voice': 'voice: recording 0:03' } }).props,
    );
    expect(manual.html).not.toContain('voice-autonomous-microphone-toggle');
    expect(manual.html).not.toContain('voice-pick-live');

    const withoutSession = renderPlugin(
      VoiceActivitySection,
      slotPropsFixture({
        sessionId: null,
        statuses: { 'po-voice': 'voice auto: listening' },
      }).props,
    );
    expect(withoutSession.html).not.toContain('voice-autonomous-microphone-toggle');
    expect(withoutSession.html).not.toContain('voice-pick-live');
  });

  it('holds a switching state while this session waits on a mode switch', () => {
    voiceSwitchPending.update(() => ({ sessionId: 'session-a', mode: 'live' }));
    const switching = renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: 'session-a' }).props);
    expect(switching.html).toContain('data-voice-phase="switching"');
    expect(switching.includes('switching to live conversation')).toBe(true);
    expect(switching.html).toMatch(/role="radiogroup"[^>]*data-disabled=""/u);
    expect(voiceGlobalActivitySource.isActive('session-a')).toBe(true);
    expect(voiceGlobalActivitySource.isActive('session-b')).toBe(false);

    // Another session does not inherit the pending switch.
    expect(renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: 'session-b' }).props).html).toContain(
      'data-voice-phase="idle"',
    );
  });

  it('offers daily work and end when Live fails to connect', () => {
    voiceMediaBrowserState.update(() => ({
      sessionId: null,
      phase: 'connected',
      realtime: {
        connection: 'failed',
        listening: false,
        speaking: false,
        muted: false,
        error: 'provider timed out.',
      },
    }));
    const failed = renderPlugin(
      VoiceActivitySection,
      slotPropsFixture({
        sessionId: 'session-a',
        statuses: { 'po-voice': 'voice live: on' },
      }).props,
    );
    expect(failed.html).toContain('data-voice-phase="realtime-failed"');
    expect(failed.includes('live could not connect')).toBe(true);
    expect(failed.includes('the live provider did not answer. You can keep talking with daily work.')).toBe(true);
    expect(failed.includes('provider timed out.')).toBe(false);
    expect(failed.html).toContain('data-testid="voice-use-daily"');
    expect(failed.html).toContain('data-testid="voice-end"');
    expect(failed.html).toContain('role="alert"');
  });

  it('shows the sign-in hint with a button only when settings can open', () => {
    const view = voiceActivityView('voice auto: listening');
    const withButton = renderPlugin(VoiceActivityCard, {
      state: { kind: 'daily', view, signInHint: true },
      actions: { signIn: () => undefined },
      pending: false,
      error: null,
    });
    expect(withButton.includes('live needs your OpenAI Codex sign-in')).toBe(true);
    expect(withButton.html).toContain('data-testid="voice-sign-in"');
    expect(withButton.includes('speak whenever you are ready')).toBe(false);

    const plain = renderPlugin(VoiceActivityCard, {
      state: { kind: 'daily', view, signInHint: true },
      actions: {},
      pending: false,
      error: null,
    });
    expect(plain.html).toContain('data-testid="voice-sign-in-hint"');
    expect(plain.html).not.toContain('data-testid="voice-sign-in"');
  });

  it('shows a browser lease conflict instead of a misleading listening state', () => {
    voiceMediaBrowserState.update(() => ({
      sessionId: 'session-a',
      phase: 'conflict',
    }));
    const fixture = slotPropsFixture({
      sessionId: 'session-a',
      statuses: { 'po-voice': 'voice auto: listening' },
    });

    const activity = renderPlugin(VoiceActivitySection, fixture.props);
    const composer = renderPlugin(VoiceComposerAction, fixture.props);

    expect(activity.html).toContain('data-voice-phase="conflict"');
    expect(activity.html).toContain('microphone unavailable');
    expect(activity.html).toContain('another Po window (the desktop app or a browser tab) is using the microphone');
    expect(composer.html).toContain('data-voice-phase="blocked"');
    expect(composer.html).toContain('manual voice is unavailable while autonomous voice is active');
  });

  it('renders accurate realtime connection controls and the local interruption limitation', () => {
    voiceMediaBrowserState.update(() => ({
      sessionId: 'session-a',
      phase: 'connected',
      realtime: {
        connection: 'connected',
        listening: true,
        speaking: true,
        muted: false,
      },
      realtimeOutputInterrupted: true,
    }));
    voiceRealtimeBrowserControls.update(() => ({
      sessionId: 'session-a',
      mute: () => undefined,
      interrupt: () => undefined,
      end: () => undefined,
    }));

    const rendered = renderPlugin(VoiceActivitySection, slotPropsFixture({ sessionId: 'session-a' }).props);

    expect(rendered.html).toContain('data-voice-phase="realtime-connected"');
    expect(rendered.includes('talking')).toBe(true);
    expect(rendered.html).toContain('>mute<');
    expect(rendered.html).toContain('>interrupt<');
    expect(rendered.html).toContain('>End voice<');
    expect(rendered.html).toContain('will stay silent until this realtime session ends');
  });

  it('blocks manual recording in another focused session while global live voice owns media', () => {
    voiceMediaBrowserState.update(() => ({
      sessionId: null,
      phase: 'connected',
      realtime: {
        connection: 'connected',
        listening: true,
        speaking: false,
        muted: false,
      },
    }));
    const fixture = slotPropsFixture({ sessionId: 'session-b', statuses: {} });
    const composer = renderPlugin(VoiceComposerAction, fixture.props);
    expect(composer.error).toBeUndefined();
    expect(composer.html).toContain('data-voice-mode="remote"');
    expect(composer.html).toContain('aria-label="live is talking in another session"');
    expect(composer.html).toContain('Live elsewhere');
    expect(composer.html).toContain('disabled=""');
  });

  it('keeps global realtime controls with the Live holder and on the global fill', () => {
    voiceMediaBrowserState.update(() => ({
      sessionId: null,
      phase: 'connected',
      realtime: {
        connection: 'connected',
        listening: true,
        speaking: false,
        muted: false,
      },
    }));
    voiceRealtimeBrowserControls.update(() => ({
      sessionId: null,
      mute: () => undefined,
      interrupt: () => undefined,
      end: () => undefined,
    }));

    const cases: Array<{
      sessionId: string | null;
      statuses: Record<string, string>;
    }> = [
      { sessionId: 'session-a', statuses: { 'po-voice': 'voice live: on' } },
      { sessionId: null, statuses: {} },
    ];
    for (const props of cases) {
      const rendered = renderPlugin(VoiceActivitySection, slotPropsFixture(props).props);
      expect(rendered.error).toBeUndefined();
      expect(rendered.html).toContain('data-voice-phase="realtime-connected"');
      expect(rendered.html).toContain('>mute<');
      expect(rendered.html).toContain('>interrupt<');
      expect(rendered.html).toContain('>End voice<');
      expect(voiceGlobalActivitySource.isActive(props.sessionId)).toBe(true);
    }
    voiceMediaBrowserState.reset();
    expect(voiceGlobalActivitySource.isActive('session-b')).toBe(false);
  });

  it('offers speech only on an attached, interactive session with the mode registered', () => {
    const props = slotPropsFixture({ sessionId: 'session-a' }).props;
    voiceMediaPageRuntime.update(() => ({
      prepareReplies: vi.fn(),
      releaseReplies: vi.fn(),
    }));
    try {
      props.ownerLiveStatus = {
        connection: 'connected',
        freshness: 'live',
        authorization: 'interactive',
        authGeneration: '1',
      };
      props.registeredModes = [];
      expect(renderPlugin(SpokenRepliesMenuItem, props).html).toBe('');
      props.registeredModes = ['voice-auto'];
      expect(renderPlugin(SpokenRepliesMenuItem, props).html).toContain('Speak replies without microphone');
      replySession.update(() => 'session-a');
      expect(renderPlugin(SpokenRepliesMenuItem, props).html).toContain('Mute spoken replies');
      props.ownerLiveStatus = {
        ...props.ownerLiveStatus,
        connection: 'offline',
        freshness: 'stale',
      };
      expect(renderPlugin(SpokenRepliesMenuItem, props).html).toBe('');
    } finally {
      replySession.reset();
      voiceMediaPageRuntime.reset();
    }
  });

  it('connects only on start, survives navigation, and releases on end and page-hide', async () => {
    const store = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore');
    const clients: Array<{
      stop: ReturnType<typeof vi.fn>;
      realtime: (state: undefined) => void;
    }> = [];
    const start = vi.fn();
    const armUserGesture = vi.fn();
    const devices: import('../src/types/clientMedia').VoiceMediaDevice[] = [];
    const page = new EventTarget();
    vi.stubGlobal(
      'window',
      Object.assign(page, {
        sessionStorage: { getItem: () => null, setItem: () => undefined },
      }),
    );
    vi.doMock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaDevice', () => ({
      BrowserVoiceMediaDevice: class {
        armUserGesture = armUserGesture;
        capabilities = { playback: true, capture: true, realtime: true };
        close = vi.fn();
      },
    }));
    vi.doMock('../src/dataTypes/voiceMediaClient', () => ({
      VoiceMediaClient: class {
        stop = vi.fn(async () => undefined);
        start = start;
        endRealtime = vi.fn();
        waitForConnection = async () => ({
          clientId: 'browser',
          connectionId: 'connection',
        });
        constructor(...args: unknown[]) {
          devices.push(args[3] as import('../src/types/clientMedia').VoiceMediaDevice);
          clients.push({
            stop: this.stop,
            realtime: args[5] as (state: undefined) => void,
          });
        }
      },
    }));
    try {
      store.replySession.reset();
      voiceMediaPageRuntime.reset();
      store.activeVoiceSession.reset();
      store.voiceMediaHandoff.reset();
      const runtimeModule = '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_components/VoiceMediaRuntime';
      const shell = await import('@agimon-ai/po-web-security/browser');
      const releaseIdentity = shell.bindClientMetadata(() =>
        encodePoClientMetadata({
          version: 1,
          deviceId: 'device-a',
          instanceId: 'tab-a',
          clientKind: 'web',
          deviceName: 'A',
          nameUpdatedAt: 0,
        }),
      );
      unbindMetadata = releaseIdentity;
      const { startVoiceMediaRuntime } = await import(runtimeModule);
      const runtime = {
        invokeServerMethod: vi.fn(async () => undefined),
        mount: { scope: 'session', sessionId: 'session-a' },
      } as Parameters<typeof startVoiceMediaRuntime>[0];
      const unmount = startVoiceMediaRuntime(runtime);
      await Promise.resolve();
      expect(armUserGesture).toHaveBeenCalledOnce();
      expect(start).not.toHaveBeenCalled();
      expect(clients).toHaveLength(0);
      // A global activation on the server has no transport through which to reach this idle page.
      const instance = store.voiceMediaPageRuntime.store.state as {
        prepareLiveActivation(): Promise<unknown>;
        prepareReplies(sessionId: string): Promise<void>;
        focus(sessionId: string): void;
      };
      await Promise.all([instance.prepareLiveActivation(), instance.prepareLiveActivation()]);
      expect(start).toHaveBeenCalledTimes(1);
      unmount();
      startVoiceMediaRuntime(runtime);
      expect(start).toHaveBeenCalledTimes(1);
      clients[0]!.realtime(undefined);
      expect(clients[0]!.stop).toHaveBeenCalledOnce();
      await instance.prepareLiveActivation();
      expect(start).toHaveBeenCalledTimes(2);
      clients[1]!.realtime(undefined);
      await vi.waitFor(() => expect(clients[1]!.stop).toHaveBeenCalledOnce());
      await instance.prepareReplies('session-a');
      expect(devices[2]!.capabilities).toMatchObject({
        playback: true,
        capture: false,
        realtime: false,
      });
      expect(devices[2]!.prepare).toBeUndefined();
      await expect(devices[2]!.startCapture(vi.fn())).rejects.toThrow('do not allow recording');
      instance.focus('session-b');
      expect(clients[2]!.stop).toHaveBeenCalledOnce();
      await instance.prepareLiveActivation();
      page.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(clients[3]!.stop).toHaveBeenCalledOnce());
    } finally {
      page.dispatchEvent(new Event('pagehide'));
      store.replySession.reset();
      voiceMediaPageRuntime.reset();
      vi.unstubAllGlobals();
      vi.doUnmock('../src/dataTypes/voiceMediaClient');
      vi.doUnmock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaDevice');
    }
  });

  it('prepares the Live lease again for retry and Take over after a conflict, keeping the generation', async () => {
    const store = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore');
    let card: { picker?: { onPick(mode: string): void } } = {};
    const control = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          ownershipConflict: { owner: { generation: 7, deviceName: 'B' } },
        },
      })
      .mockResolvedValue({ ok: true, data: {} });
    const prepareLiveActivation = vi.fn(async () => ({
      clientId: 'tab-a',
      connectionId: 'global',
    }));
    const liveStatus = vi.fn(async () => ({
      ok: true,
      data: { state: 'disabled', signedIn: true },
    }));
    vi.doMock('../generated/client', () => ({
      voice: {
        host: { liveStatus },
        session: () => ({ control }),
      },
    }));
    vi.doMock('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard', () => ({
      VoiceActivityCard: (props: typeof card) => {
        card = props;
        return null;
      },
    }));
    try {
      vi.resetModules();
      store.voiceMediaPageRuntime.update(() => ({ prepareLiveActivation }));
      store.voiceMediaBrowserState.update(() => ({
        sessionId: null,
        phase: 'connected',
        realtime: {
          connection: 'closed',
          listening: false,
          speaking: false,
          muted: false,
        },
      }));
      const { VoiceActivitySection: Section } =
        await import('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivitySection');
      renderPlugin(
        Section,
        slotPropsFixture({
          sessionId: 's',
          statuses: { 'po-voice': 'voice auto: listening' },
        }).props,
      );
      card.picker!.onPick('live');
      await vi.waitFor(() => expect(store.voiceMediaBrowserState.store.state?.actions).toBeDefined());
      const live = {
        action: 'switch',
        mode: 'live',
        browser: { clientId: 'tab-a', connectionId: 'global' },
      };
      store.voiceMediaBrowserState.store.state!.actions!.takeOver();
      await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
      expect(prepareLiveActivation).toHaveBeenLastCalledWith(7);
      expect(control).toHaveBeenLastCalledWith({
        body: { ...live, takeoverGeneration: 7 },
      });
      store.voiceMediaBrowserState.store.state!.actions!.retry();
      await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(3));
      expect(prepareLiveActivation).toHaveBeenLastCalledWith(undefined);
      expect(control).toHaveBeenLastCalledWith({ body: live });
      expect(liveStatus).toHaveBeenCalledTimes(3);
    } finally {
      store.replySession.reset();
      voiceMediaPageRuntime.reset();
      vi.doUnmock('../generated/client');
      vi.doUnmock('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard');
    }
  });

  it('keeps a displaced Live client for standby, and still releases it on an intentional end', async () => {
    const store = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore');
    type Callbacks = {
      stop: ReturnType<typeof vi.fn>;
      connection: (phase: string, error?: unknown) => void;
      realtime: (state: unknown, interrupted?: boolean) => void;
    };
    const clients: Callbacks[] = [];
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), {
        sessionStorage: { getItem: () => null },
      }),
    );
    vi.doMock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaDevice', () => ({
      BrowserVoiceMediaDevice: class {
        armUserGesture = vi.fn();
        close = vi.fn();
      },
    }));
    vi.doMock('../src/dataTypes/voiceMediaClient', () => ({
      VoiceMediaClient: class {
        stop = vi.fn(async () => undefined);
        start = vi.fn();
        endRealtime = vi.fn();
        waitForConnection = async () => ({
          clientId: 'tab-a',
          connectionId: 'global',
        });
        constructor(...args: unknown[]) {
          clients.push({
            stop: this.stop,
            connection: args[4] as Callbacks['connection'],
            realtime: args[5] as Callbacks['realtime'],
          });
        }
      },
    }));
    try {
      vi.resetModules();
      store.replySession.reset();
      voiceMediaPageRuntime.reset();
      store.activeVoiceSession.reset();
      store.voiceMediaHandoff.reset();
      const shell = await import('@agimon-ai/po-web-security/browser');
      unbindMetadata = shell.bindClientMetadata(() =>
        encodePoClientMetadata({
          version: 1,
          deviceId: 'device-a',
          instanceId: 'tab-a',
          clientKind: 'web',
          deviceName: 'A',
          nameUpdatedAt: 0,
        }),
      );
      const runtimeModule = '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_components/VoiceMediaRuntime';
      const { startVoiceMediaRuntime } = await import(runtimeModule);
      startVoiceMediaRuntime({ invokeServerMethod: vi.fn(async () => undefined) });
      const instance = store.voiceMediaPageRuntime.store.state as {
        prepareLiveActivation(): Promise<unknown>;
      };
      await instance.prepareLiveActivation();
      const live = clients[0]!;
      live.realtime({
        connection: 'connected',
        listening: true,
        speaking: false,
        muted: false,
      });
      live.realtime(undefined, true);
      expect(live.stop).not.toHaveBeenCalled();
      expect(store.voiceMediaBrowserState.store.state?.realtime).toBeUndefined();
      const owner = {
        deviceId: 'device-a',
        instanceId: 'tab-b',
        connectionId: 'c',
        generation: 3,
        deviceName: 'A',
      };
      live.connection(
        'conflict',
        Object.assign(new Error('Standby'), {
          conflict: { code: 'VOICE_OWNERSHIP_CONFLICT', owner },
        }),
      );
      expect(store.voiceMediaBrowserState.store.state?.ownership?.kind).toBe('standby');
      await instance.prepareLiveActivation();
      expect(clients).toHaveLength(1);
      live.realtime(undefined, false);
      expect(live.stop).toHaveBeenCalledOnce();
    } finally {
      store.replySession.reset();
      voiceMediaPageRuntime.reset();
      vi.unstubAllGlobals();
      vi.doUnmock('../src/dataTypes/voiceMediaClient');
      vi.doUnmock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/browserMediaDevice');
    }
  });

  it('refuses a device-only shell identity instead of inventing a voice instance', () => {
    const release = bindClientMetadata(() =>
      encodePoClientMetadata({
        version: 1,
        deviceId: 'device-a',
        clientKind: 'web',
        deviceName: 'A',
        nameUpdatedAt: 0,
      }),
    );
    try {
      expect(() => browserVoiceMediaClientId()).toThrow('shell client instance identity');
    } finally {
      release();
    }
  });

  it('uses the shared shell instance as browser media identity across runtime remounts in the same tab', () => {
    expect(browserVoiceMediaClientId()).toBe('tab-a');
    expect(browserVoiceMediaClientId()).toBe('tab-a');
  });
});
