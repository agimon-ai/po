import type { ComputerSupervisor } from '../../src/composition/computer';

export const testSupervisor: ComputerSupervisor = {
  authorizeCommand: () => true,
  begin: async () => ({
    runId: 'test',
    leaseGeneration: 1,
    heartbeat: async () => true,
    output: async () => {},
    finish: async () => {},
    fail: async () => {},
  }),
};
