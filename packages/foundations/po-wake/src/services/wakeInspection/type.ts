import type { EphemeralForkOptions } from '@agimon-ai/po-core/childSession';

export interface WakeInspectionOptions {
  /** Include steering-only reads when SteeringPacket evaluation is enabled. */
  readonly includeIntelligence?: boolean;
  /** Optional async authority/evidence fence rechecked before every lazy inspection tool call. */
  readonly verifyBeforeTool?: () => boolean | Promise<boolean>;
}

export type WakeInspection = Required<Pick<EphemeralForkOptions, 'discoverForkReads' | 'beforeTool'>>;
