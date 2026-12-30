import { defineWebLifecycle } from '@agimon-ai/po-core/native';
import { AppState, Platform } from 'react-native';

import {
  backgroundNativeVoice,
  bindNativeDailyHandoff,
  bindNativePlayback,
  dropNativeVoice,
} from '../_lib/nativeVoiceController.native';

export default defineWebLifecycle((runtime) => {
  const mount = runtime.mount;
  if (mount?.scope !== 'session') return;
  const unfollow = bindNativeDailyHandoff();
  const unsubscribe = bindNativePlayback(
    mount.sessionId,
    () => runtime.composerSubmitBinding?.(mount.sessionId),
    runtime.onBeforeComposerSubmit?.bind(runtime),
  );
  // iOS may suspend before another frame arrives. Resume never requests a new microphone.
  const subscription =
    Platform.OS === 'ios' || Platform.OS === 'android'
      ? AppState.addEventListener('change', (state) => {
          if (state === 'background') backgroundNativeVoice(Platform.OS === 'android');
        })
      : undefined;
  return () => {
    subscription?.remove();
    unfollow();
    if (unsubscribe()) void dropNativeVoice(mount.sessionId);
  };
});
