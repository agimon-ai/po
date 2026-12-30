import { createNodeTelemetryHost } from '../bin/telemetryHost.js';
import { createPiTelemetryExtension } from './piTelemetry.js';

export const piTelemetryExtension = createPiTelemetryExtension({ telemetryHost: createNodeTelemetryHost() });
export default piTelemetryExtension;
