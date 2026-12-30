// The shared file system cases against Node's ExecutionEnv; spike.test.ts runs the same cases on DoFileSystem in workerd.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createExpectAssertions } from '@agimon-ai/po-agent/testing';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { createFileSystemCases } from './fileSystemCases';

describe('shared file system cases on NodeExecutionEnv', () => {
  const cases = createFileSystemCases(createExpectAssertions(expect), BACKGROUND_CONTEXT, async (use) => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-fs-'));
    try {
      await use(new NodeExecutionEnv({ cwd }));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  for (const c of cases) it(c.name, () => c.run());
});
