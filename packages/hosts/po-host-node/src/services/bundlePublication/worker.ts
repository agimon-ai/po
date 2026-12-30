// Node-only publication worker: BundleSigner deliberately retains its synchronous API.
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

import type { PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { BundleProfile } from '@agimon-ai/po-web-security';

import { createBundleSigner } from '../bundleSigner';

const { stateDir, publicationRoot, assetsDir, profile } = workerData as {
  stateDir: string;
  publicationRoot: string;
  assetsDir: string;
  profile: BundleProfile;
  minimumLogLevel?: PoLogLevel;
};
let staging: string | undefined;
try {
  staging = fs.mkdtempSync(path.join(publicationRoot, '.staging-'));
  const snapshot = path.join(staging, 'assets');
  fs.cpSync(assetsDir, snapshot, { recursive: true });
  const signed = createBundleSigner(stateDir).sign(snapshot, profile);
  if (signed === undefined) throw new Error('The composition is empty and cannot be published.');
  parentPort!.postMessage({ signed, assetsDir: snapshot });
} catch (error) {
  if (staging !== undefined) fs.rmSync(staging, { recursive: true, force: true });
  throw error;
}
