import { createPoTelemetry } from '@agimon-ai/po-core/telemetry';

import { VoiceWorkerClient } from '../voiceWorkerClient/sync';

export const defaultSpoolDirectory = () => '';
export const defaultClient = (options: ConstructorParameters<typeof VoiceWorkerClient>[0]) =>
  new VoiceWorkerClient(options);
export const defaultTelemetry = () =>
  createPoTelemetry({
    serviceName: 'po-voice-autonomous',
    packageName: '@agimon-ai/po-voice',
    env: {},
    enableLogs: true,
    enableTraces: true,
  });
