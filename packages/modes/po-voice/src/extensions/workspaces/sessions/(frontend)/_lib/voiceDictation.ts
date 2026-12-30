import { createDictationStore } from './dictationStore';

// Web channel, lifecycle and composer can be bundled independently.
declare global {
  var __poVoiceDictationV1: ReturnType<typeof createDictationStore> | undefined;
}

export const { voiceDictationChannel, bindVoiceDictation, useVoiceDictation } = (globalThis.__poVoiceDictationV1 ??=
  createDictationStore());
