import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import type { StyleSystemHost } from '@agimon-ai/po-style-system-tooling';

import type { DesignCheckFileSystem } from '../../src/services/designCheck/type';
import { createAtomicDesignOperationFiles } from '../../src/services/designOperations/sync';
import type { DesignOperationFiles } from '../../src/services/designOperations/type';
import { StoryPreviewService } from '../../src/services/storyPreview/standalone';
import type { StoryPreviewFiles, StoryPreviewServiceDependencies } from '../../src/services/storyPreview/type';

export const nodeDesignCheckFiles: DesignCheckFileSystem = fs;
export const nodeDesignOperationFiles: DesignOperationFiles = createAtomicDesignOperationFiles(fs, path);
export const nodeStoryPreviewFiles: StoryPreviewFiles = fs;
export const nodeStyleSystemHost: StyleSystemHost = {
  fs: fs as StyleSystemHost['fs'],
  path: {
    sep: path.sep,
    basename: path.basename,
    dirname: path.dirname,
    extname: path.extname,
    isAbsolute: path.isAbsolute,
    join: path.join,
    normalize: path.normalize,
    parse: path.parse,
    relative: path.relative,
    resolve: path.resolve,
  },
  os: {
    homedir: os.homedir,
    tmpdir: os.tmpdir,
  },
  module: {
    createRequire: (filename) => createRequire(filename),
  },
};

export function createNodeStoryPreviewService(
  workspaceRoot: string,
  dependencies: Partial<StoryPreviewServiceDependencies> = {},
  temporaryDirectory?: string,
): StoryPreviewService {
  return new StoryPreviewService(
    workspaceRoot,
    { files: nodeStoryPreviewFiles, host: nodeStyleSystemHost, ...dependencies },
    temporaryDirectory,
  );
}
