import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { NativeReleaseError } from '../../dataTypes/nativeReleaseError';
import {
  getRecordingDiagnostics,
  NativePcmPlayer,
  NativeRecording,
  subscribeInterruptions,
  type NativePlayback,
  type NativeRecordingResult,
} from '../nativeAudio';

/** App-owned hardware. Construction never requests microphone permission. */
export function createNativeAudioSession(): NonNullable<WebPluginSlotProps['nativeAudio']> & {
  prepareRealtime(): Promise<void>;
} {
  const player = new NativePcmPlayer();
  const playbacks = new Set<NativePlayback>();
  const startingPlayback = new Set<Promise<NativePlayback>>();
  let capture: { current: NativeRecording | undefined; release(): Promise<void> } | undefined;
  let closing: Promise<void> | undefined;
  let preparing: Promise<void> | undefined;

  async function releaseCapture() {
    await capture?.release();
  }

  async function drain() {
    try {
      await releaseCapture();
    } finally {
      // A late context activation must not reclaim the audio route from WebRTC.
      await Promise.allSettled(startingPlayback);
      for (const playback of playbacks) playback.stop();
      playbacks.clear();
      await player.close();
    }
  }

  return {
    releaseCapture,
    getRecordingDiagnostics: () => getRecordingDiagnostics(capture?.current),
    subscribeInterruptions,
    async startRecording(handlers, signal) {
      if (closing) throw new Error('The audio session is closed.');
      if (capture || preparing) throw new Error('The audio session is busy.');
      if (signal?.aborted) throw new Error('Recording cancelled.');
      const controller = new AbortController();
      let stopping: Promise<NativeRecordingResult> | undefined;
      const owner = {
        current: undefined as NativeRecording | undefined,
        async release() {
          controller.abort();
          if (!owner.current) {
            try {
              await pending;
            } catch (error) {
              // Permission denial is safe, but an uncertain startup stays latched.
              if (error instanceof NativeReleaseError) throw error;
              return;
            }
          }
          await stop();
        },
      };
      function cancel() {
        // A failed stop stays attached for releaseCapture to report.
        void owner.release().catch(() => {});
      }
      function clear() {
        signal?.removeEventListener('abort', cancel);
        if (capture === owner) capture = undefined;
      }
      function stop() {
        stopping ??= (async () => {
          const current = owner.current ?? (await pending);
          const result = await current.stop();
          current.assertReleased();
          clear();
          return result;
        })();
        return stopping;
      }
      const pending = NativeRecording.start(
        {
          onPcm(pcm) {
            if (capture === owner && !controller.signal.aborted && !stopping) handlers.onPcm(pcm);
          },
          onEnded(result) {
            if (capture !== owner || controller.signal.aborted || stopping) return;
            try {
              owner.current?.assertReleased();
              if (owner.current) clear();
              else cancel();
            } catch {
              cancel();
            }
            handlers.onEnded(result);
          },
        },
        controller.signal,
      );
      capture = owner;
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        owner.current = await pending;
      } catch (error) {
        if (!(error instanceof NativeReleaseError)) clear();
        throw error;
      }
      if (controller.signal.aborted) {
        await stop();
        throw new Error(closing ? 'The audio session is closed.' : 'Recording cancelled.');
      }
      return { stop };
    },
    async playPcm(pcm) {
      if (closing || preparing) throw new Error('The audio session is closed.');
      const pending = player.play(pcm);
      startingPlayback.add(pending);
      try {
        const playback = await pending;
        if (closing || preparing) {
          playback.stop();
          throw new Error('The audio session is closed.');
        }
        playbacks.add(playback);
        void playback.completion.then(() => playbacks.delete(playback));
        return playback;
      } finally {
        startingPlayback.delete(pending);
      }
    },
    prepareRealtime() {
      if (closing) return Promise.reject(new Error('The audio session is closed.'));
      preparing ??= drain().finally(() => {
        preparing = undefined;
      });
      return preparing;
    },
    close() {
      closing ??= preparing ?? drain();
      return closing;
    },
  };
}
