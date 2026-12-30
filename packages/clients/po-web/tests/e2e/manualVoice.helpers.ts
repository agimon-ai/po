import type { Page } from '@playwright/test';

import type { CockpitFixture } from '../support/cockpit';

/** The supervised test session has no mode runtime. Publish its voice catalog explicitly. */
export function registerVoice(
  cockpit: CockpitFixture,
  options?: { activation?: 'inactive' | 'activating' | 'active' | 'deactivating' },
) {
  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      id: 'voice-catalog',
      customType: 'po-modes',
      data: {
        version: 1,
        revision: 1,
        modes: [
          {
            id: 'voice-auto',
            label: 'Autonomous voice',
            description: 'Voice capture',
            order: 30,
            activation: options?.activation ?? 'inactive',
            condition: 'ready',
            actions: [{ id: 'activate', label: 'Activate', description: '', needsInput: false, enabled: true }],
          },
        ],
      },
    },
  });
}

/** Deterministic browser capture with an intercepted manual transcription endpoint. */
export async function mockManualVoice(page: Page) {
  const mediaRequests: Array<{
    url: string;
    method: string;
    contentType: string | undefined;
    duration: string | undefined;
    bodyLength: number;
  }> = [];

  await page.addInitScript(() => {
    class FakeMediaRecorder {
      public static isTypeSupported(type: string): boolean {
        return type === 'audio/webm;codecs=opus';
      }

      public readonly mimeType = 'audio/webm;codecs=opus';
      public state: 'inactive' | 'recording' = 'inactive';
      public ondataavailable: ((event: { data: Blob }) => void) | null = null;
      public onerror: ((event: { error?: Error }) => void) | null = null;
      public onstop: (() => void) | null = null;

      public start(): void {
        this.state = 'recording';
      }

      public stop(): void {
        this.ondataavailable?.({ data: new Blob(['recorded-audio'], { type: this.mimeType }) });
        this.state = 'inactive';
        this.onstop?.();
      }
    }

    Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: FakeMediaRecorder });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => [
          { deviceId: 'physical-mic', groupId: 'built-in', label: 'Built-in microphone', kind: 'audioinput' },
        ],
        addEventListener() {},
        removeEventListener() {},
        getUserMedia: async () => ({
          getTracks: () => [
            {
              stop: () => {
                const state = globalThis as typeof globalThis & { __manualVoiceTrackStops?: number };
                state.__manualVoiceTrackStops = (state.__manualVoiceTrackStops ?? 0) + 1;
              },
            },
          ],
        }),
      },
    });
  });

  await page.route('**/api/workspaces/*/sessions/*/plugins/voice-media/manual/**', async (route) => {
    const request = route.request();
    mediaRequests.push({
      url: request.url(),
      method: request.method(),
      contentType: request.headers()['content-type'],
      duration: request.headers()['x-po-audio-duration-ms'],
      bodyLength: request.postDataBuffer()?.byteLength ?? 0,
    });
    if (new URL(request.url()).pathname.endsWith('/manual/transcribe')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ transcript: 'dictated text' }),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'unexpected' }),
    });
  });

  return mediaRequests;
}
