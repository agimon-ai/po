import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { createNodeTelemetryHost } from '@agimon-ai/po-logsink';

import type { BridgeHost } from '../../host.js';

/** Node composition root for standalone Pi extension loading. */
export const piHost: BridgeHost = {
  cwd: () => process.cwd(),
  env: () => process.env,
  homeDir: () => homedir(),
  fs,
  path: { dirname, join, resolve },
  sha256Hex: (value) => createHash('sha256').update(value).digest('hex'),
  emitWarning: (message) => process.emitWarning(message),
  onBeforeExit: (listener) => {
    process.once('beforeExit', listener);
  },
  createTelemetryHost: (options) => createNodeTelemetryHost(options),
};
