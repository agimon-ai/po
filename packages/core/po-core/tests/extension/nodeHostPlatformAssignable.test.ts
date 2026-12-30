import { ExecutionError as AgentExecutionError, FileError as AgentFileError } from '@agimon-ai/po-agent/env';
import {
  ExecutionError as ContractExecutionError,
  FileError as ContractFileError,
  type FileSystem,
} from '@agimon-ai/po-contract/env';
import type { NodeExecutionEnv, NodeHostPlatform } from '@agimon-ai/po-host-node';
import { describe, expect, expectTypeOf, it } from 'vitest';

import type { PoPlatform } from '../../src/schemas/platform';

// po-host-node owns the Node platform now; it must still satisfy the core contract structurally.
describe('Node host platform', () => {
  it('is assignable to PoPlatform and FileSystem', () => {
    expectTypeOf<NodeHostPlatform>().toMatchTypeOf<PoPlatform>();
    expectTypeOf<NodeExecutionEnv>().toMatchTypeOf<FileSystem>();
  });

  it('shares a single FileError and ExecutionError runtime constructor across po-contract and po-agent', () => {
    expect(AgentFileError).toBe(ContractFileError);
    expect(AgentExecutionError).toBe(ContractExecutionError);
    const err = new ContractFileError({
      code: 'already_exists',
      message: 'File exists',
      path: '/tmp/a',
      nativeCode: 'EEXIST',
      syscall: 'open',
    });
    expect(err).toBeInstanceOf(AgentFileError);
    expect(err.nativeCode).toBe('EEXIST');
    expect(err.syscall).toBe('open');
  });
});
