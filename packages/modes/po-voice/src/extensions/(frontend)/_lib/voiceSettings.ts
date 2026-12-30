import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

import { LIVE_DEFAULT_MODEL, LIVE_DEFAULT_VOICE, LIVE_SIGN_IN_PROVIDER, LIVE_VOICES } from '../../../constants/voice';

export function createVoiceSettingsSection(
  t: Translate,
  icon?: SettingsSectionContribution['icon'],
): SettingsSectionContribution {
  const translateCopy = (t: Translate) => ({
    label: t('voice.ui.voice', 'voice'),
    detail: t(
      'voice.ui.speakRequestsAndHearPoNarrateItsWorkAvailableVoiceFeaturesDependOnTheSessionHost',
      'Speak requests and hear Po narrate its work. Available voice features depend on the session host.',
    ),
  });
  return {
    icon,
    id: 'voice',
    ...translateCopy(t),
    translateCopy,
    order: 60,
    groups: [
      {
        id: 'start',
        get label() {
          return t('voice.ui.newSessionsStartWith', 'New sessions start with');
        },
        get detail() {
          return t('voice.ui.pressVEInASessionToStartVoice', 'Press v e in a session to start voice.');
        },
      },
      {
        id: 'live',
        get label() {
          return t('voice.ui.liveConversation', 'Live conversation');
        },
        get detail() {
          return t(
            'voice.ui.liveHandlesTheTalkingPoStillDoesTheWorkInYourSession',
            'Live handles the talking. Po still does the work in your session.',
          );
        },
        signInProvider: LIVE_SIGN_IN_PROVIDER,
      },
      {
        id: 'daily',
        get label() {
          return t('voice.ui.dailyWork', 'Daily work');
        },
        get detail() {
          return t(
            'voice.ui.listensWithTheSessionHostSTranscriberDictationFromTheComposerUsesTheSameTranscriber',
            'Listens with the session host’s transcriber. Dictation from the composer uses the same transcriber.',
          );
        },
      },
      {
        id: 'narration',
        get label() {
          return t('voice.ui.narration', 'Narration');
        },
        get detail() {
          return t(
            'voice.ui.howDailyWorkCorrectsWhatItHeardAndSpeaksBack',
            'How daily work corrects what it heard and speaks back.',
          );
        },
      },
    ],
    fields: [
      {
        id: 'mode',
        localOnly: true,
        get label() {
          return t('voice.ui.newSessionsStartWith', 'New sessions start with');
        },
        kind: 'select',
        keyPath: ['voice', 'mode'],
        group: 'start',
        presentation: 'cards',
        defaultValue: 'legacy',
        options: [
          {
            value: 'live',
            get label() {
              return t('voice.ui.liveConversation', 'Live conversation');
            },
            get detail() {
              return t(
                'voice.ui.experimentalBackAndForthTalkThatAnswersAsYouSpeakBestForThinkingOutLoudWithPo',
                'Experimental. Back-and-forth talk that answers as you speak. Best for thinking out loud with Po.',
              );
            },
          },
          {
            value: 'legacy',
            get label() {
              return t('voice.ui.dailyWork', 'Daily work');
            },
            get detail() {
              return t(
                'voice.ui.sayARequestPoTranscribesItAndNarratesAsItWorksBestWhilePoIsBusy',
                'Say a request, Po transcribes it and narrates as it works. Best while Po is busy.',
              );
            },
          },
        ],
      },
      {
        id: 'live-voice',
        localOnly: true,
        get label() {
          return t('voice.ui.voiceLowercase', 'Voice');
        },
        kind: 'select',
        keyPath: ['voice', 'live', 'voice'],
        group: 'live',
        get placeholder() {
          return t('voice.ui.defaultVoice', 'Default ({voice})', { voice: LIVE_DEFAULT_VOICE });
        },
        options: LIVE_VOICES.map((value) => ({ value, label: value })),
      },
      {
        id: 'live-model',
        localOnly: true,
        get label() {
          return t('voice.ui.model', 'Model');
        },
        kind: 'text',
        keyPath: ['voice', 'live', 'model'],
        group: 'live',
        placeholder: LIVE_DEFAULT_MODEL,
      },
      {
        id: 'fast-model',
        localOnly: true,
        get label() {
          return t('voice.fast.settings.model1', 'Fast computer use model');
        },
        kind: 'model',
        keyPath: ['voice', 'live', 'fastModel'],
        defaultTier: 'fast',
        group: 'live',
        get detail() {
          return t(
            'voice.fast.settings.detail',
            'Uses this Mac while you talk. It must see pictures and use tools. Tried in this order, then the Fast tier.',
          );
        },
      },
      {
        id: 'fast-model2',
        localOnly: true,
        get label() {
          return t('voice.fast.settings.model2', 'Second choice');
        },
        kind: 'model',
        keyPath: ['voice', 'live', 'fastModel2'],
        defaultTier: 'fast',
        group: 'live',
      },
      {
        id: 'fast-model3',
        localOnly: true,
        get label() {
          return t('voice.fast.settings.model3', 'Third choice');
        },
        kind: 'model',
        keyPath: ['voice', 'live', 'fastModel3'],
        defaultTier: 'fast',
        group: 'live',
      },
      {
        id: 'engine',
        localOnly: true,
        get label() {
          return t('voice.ui.transcriber', 'Transcriber');
        },
        kind: 'select',
        keyPath: ['voice', 'engine'],
        group: 'daily',
        get detail() {
          return t('voice.ui.autoUsesTheFirstOneItFinds', 'Auto uses the first one it finds.');
        },
        options: ['auto', 'whisper-cpp', 'openai-whisper', 'mlx-whisper'].map((value) => ({ value, label: value })),
      },
      {
        id: 'language',
        localOnly: true,
        get label() {
          return t('voice.ui.language', 'Language');
        },
        kind: 'text',
        keyPath: ['voice', 'language'],
        group: 'daily',
        placeholder: 'en',
      },
      ...['whisper-cpp', 'openai-whisper', 'mlx-whisper'].flatMap((engine) => [
        {
          id: `${engine}-binary`,
          localOnly: true,
          get label() {
            return t('voice.ui.engineExecutable', '{engine} executable', { engine });
          },
          kind: 'text' as const,
          keyPath: ['voice', 'adapters', engine, 'binary'],
          group: 'daily',
        },
        {
          id: `${engine}-model`,
          localOnly: true,
          get label() {
            return t('voice.ui.engineModel', '{engine} model', { engine });
          },
          kind: 'text' as const,
          keyPath: ['voice', 'adapters', engine, 'model', engine === 'whisper-cpp' ? 'path' : 'id'],
          group: 'daily',
        },
      ]),
      {
        id: 'correction-model',
        localOnly: true,
        get label() {
          return t('voice.ui.correctionAndNarrationModel', 'Correction and narration model');
        },
        // No thinking key: Custom shows only the model picker.
        kind: 'model',
        keyPath: ['voice', 'autoCapture', 'model'],
        defaultTier: 'fast',
        group: 'narration',
      },
      {
        id: 'endpoint',
        localOnly: true,
        get label() {
          return t('voice.ui.silenceBeforeSendingMs', 'Silence before sending (ms)');
        },
        kind: 'number',
        keyPath: ['voice', 'autoCapture', 'utteranceIdleMs'],
        group: 'daily',
      },
      {
        id: 'transcription-timeout',
        localOnly: true,
        get label() {
          return t('voice.ui.transcriptionTimeoutMs', 'Transcription timeout (ms)');
        },
        kind: 'number',
        keyPath: ['voice', 'autoCapture', 'transcriptionTimeoutMs'],
        group: 'daily',
      },
      {
        id: 'narration-engine',
        localOnly: true,
        get label() {
          return t('voice.ui.narrationEngine', 'Narration engine');
        },
        kind: 'select',
        keyPath: ['voice', 'autoCapture', 'tts', 'engine'],
        group: 'narration',
        options: [{ value: 'macos-say', label: 'macOS say' }],
      },
      {
        id: 'narration-voice',
        localOnly: true,
        get label() {
          return t('voice.ui.narrationVoice', 'Narration voice');
        },
        kind: 'text',
        keyPath: ['voice', 'autoCapture', 'tts', 'voice'],
        group: 'narration',
      },
      {
        id: 'narration-rate',
        localOnly: true,
        get label() {
          return t('voice.ui.narrationRate', 'Narration rate');
        },
        kind: 'number',
        keyPath: ['voice', 'autoCapture', 'tts', 'rate'],
        group: 'narration',
      },
    ],
  };
}

export const voiceSettingsSection = createVoiceSettingsSection((_key, fallback) => fallback);

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
