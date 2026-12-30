import { resolveVoiceConfig, type PoConfigContext, type VoiceConfig } from '@agimon-ai/po-config';
import type { PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';
import { Schema } from 'effect';

import { voiceGreetingMethod, voiceWorkCueMethod } from '../../schemas/voiceGreeting';
import type { ClientNarrationSynthesizer } from '../clientMedia';
import { encodePcm16Wav } from '../pcm';

const phrases = [
  'Hey, good to see you.',
  'Welcome back.',
  "Hi there. What's on your mind?",
  "Hello, I'm ready when you are.",
  'Hey, pull up a seat.',
];

/** Render fixed cues without opening a Voice session, capturing audio or requesting playback. */
export function createCueMethods(
  synthesizer: ClientNarrationSynthesizer,
  settings: () => PoConfigContext | undefined,
  lifetime: AbortSignal,
  availableGeneration: () => number | undefined,
) {
  let pending = false;
  async function render(text: string | undefined, caller: PoPluginCaller) {
    const generation = availableGeneration();
    if (generation === undefined) return {};
    if (!text || pending || !caller.client?.instanceId || lifetime.aborted || caller.signal?.aborted) return {};
    pending = true;
    try {
      const snapshot = settings();
      if (!snapshot?.settings.voice?.autoCapture?.tts) return {};
      const voice = structuredClone(snapshot.settings.voice) as VoiceConfig;
      const config = resolveVoiceConfig(voice, snapshot.harness.profileVoice).autoCapture?.tts;
      if (!config) return {};
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5_000), ...(caller.signal ? [caller.signal] : [])]);
      const pcm = await synthesizer.synthesize({ id: 0, kind: 'final', text, config }, signal);
      if (generation !== availableGeneration() || signal.aborted || !pcm.length || pcm.length > 190_000) return {};
      return { wav: Schema.encodeSync(Schema.Uint8ArrayFromBase64)(encodePcm16Wav(pcm)) };
    } catch {
      // Optional audio must not surface provider errors or retry against another engine.
      return {};
    } finally {
      pending = false;
    }
  }
  return {
    greetingMethod: defineServerMethod(voiceGreetingMethod, ({ phrase }, caller) => render(phrases[phrase], caller)),
    workCueMethod: defineServerMethod(voiceWorkCueMethod, ({ cue }, caller) =>
      render(cue === 'working' ? "I'm working on it." : undefined, caller),
    ),
  };
}
