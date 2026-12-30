import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SESSION_ARTIFACT_DIR_ENV } from '@agimon-ai/po-artifact/artifactFiles';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { vi } from 'vitest';

import type { CanvasFileContext } from '../../src/services/canvasFiles/type';

export const SESSION_ID = 'session1';

export const board = (title = 'Board') => ({
  version: 1 as const,
  title,
  nodes: [
    { id: 'a', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'docs/a.md' } },
    { id: 'n', type: 'note', position: { x: 300, y: 0 }, text: 'Hi' },
  ],
  edges: [{ id: 'e', source: 'a', target: 'n', label: 'Next' }],
});

/** A canonical temporary workspace and artifact folder with the Node `po/fs`. */
export async function canvasFixture(): Promise<{
  base: string;
  workspace: string;
  artifacts: string;
  files: Omit<CanvasFileContext, 'signal'>;
  logger: { warn(message: string, error: unknown): void };
  dispose(): Promise<void>;
}> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'po-canvas-')));
  const workspace = path.join(base, 'ws');
  const artifacts = path.join(base, 'artifacts', SESSION_ID);
  await mkdir(workspace);
  const platform = createNodePlatform();
  return {
    base,
    workspace,
    artifacts,
    logger: { warn: vi.fn() },
    files: {
      cwd: workspace,
      path: platform.path,
      fileSystem: platform.env(workspace),
      guardedFiles: platform.guardedFiles,
      sessionId: SESSION_ID,
      environment: { [SESSION_ARTIFACT_DIR_ENV]: artifacts },
    },
    dispose: () => rm(base, { recursive: true, force: true }),
  };
}

export async function statusOf(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error && 'status' in error ? Number(error.status) : -1;
  }
  throw new Error('expected a refusal');
}
