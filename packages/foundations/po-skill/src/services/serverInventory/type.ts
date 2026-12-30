import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';

export type DiscoveryInput = Pick<
  PoHeadlessExecutionContext,
  'repoRoot' | 'cwd' | 'configHomeDirectory' | 'environment'
>;
