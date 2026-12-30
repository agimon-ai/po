import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { onTestFinished } from 'vitest';

import { createCheckOperations } from '../../src/services/designOperations/shared';
import { createStoryReviewState } from '../../src/services/storyReviewState';
import type { RenderProvenance } from '../../src/types/renderProvenance';
export async function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'story-')));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = createNodePlatform().env(root);
  const open = () => createStoryReviewState({ fs: files, path, sessionId: 'session', piAgentDirectory: root });
  const storyPath = 'src/View.stories.tsx';
  const source = 'export default {}; export const Main = {};';
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, storyPath), source);
  fs.writeFileSync(path.join(root, 'src/style.css'), '');
  const target = { version: 1, appPath: '.', storyPath, storyExport: 'Main', sourceRoots: ['src'] };
  const targetPath = 'target.json';
  const reportPath = 'check.json';
  fs.writeFileSync(path.join(root, targetPath), JSON.stringify(target));
  await createCheckOperations({ fs: files, path, cwd: root, workspaceRoot: root }).check(
    { targetPath, reportPath },
    new AbortController().signal,
  );
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const provenance: RenderProvenance = {
    checkoutRoot: root,
    sourceProjectPath: '.',
    renderHostPath: '.',
    storyPath,
    storyExport: 'Main',
    componentTitle: 'View',
    resolvedColorScheme: 'dark',
    viewport: { width: 100, height: 100 },
    capturePolicy: 'rest',
    interactionCoverage: [],
    incompleteEvidence: [],
    fixtureArgsDigest: sha256('{}'),
    renderContextFingerprint: sha256('brand'),
    fileDigests: { 'src/style.css': sha256(''), [storyPath]: sha256(source) },
    frameManifest: [{ frameId: 'rest', path: 'artifact:view.png', sha256: sha256(png) }],
    targetManifestPath: targetPath,
    targetManifestDigest: sha256(JSON.stringify(target)),
    sourceRoots: ['src'],
    platform: 'web',
    toolingVersions: { vite: '1', playwright: '2', tooling: '3' },
  };
  return {
    root,
    files,
    open,
    png,
    review: { reviewId: 'review', artifactId: 'render', provenance, status: 'completed' },
  };
}
