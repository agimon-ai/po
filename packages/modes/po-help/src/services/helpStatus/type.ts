import type { PoPackageFailureRecord, PoPackageHealth } from '@agimon-ai/po-core/help';

import type { PoHelpActivation } from '../../schemas/helpService';

export interface HelpStatusCapability {
  source: string;
  name: string;
  active: boolean;
  reason?: string;
  description?: string;
}

export interface HelpStatusReport {
  activation: PoHelpActivation;
  ready: boolean;
  revision: number;
  counts: { skills: number | null; tools: number };
  skills: readonly HelpStatusCapability[];
  tools: readonly HelpStatusCapability[];
  diagnostics: readonly { source?: string; code: string }[];
  /** Global and workspace packages whose latest build did not load or apply, newest last. */
  packages: readonly PoPackageFailureRecord[];
  lifecycle?: ReturnType<NonNullable<PoPackageHealth['diagnostics']>>;
  truncated: boolean;
}
