import { defineServiceContract } from './serverScope';

/** One number a source can supply. An objective may use it only when its kind, and its unit if named, are the same. */
export interface PoMeasurementMetric {
  readonly id: string;
  readonly title: string;
  /** Leave this out when the unit can change at the source. Then compare the unit of each request instead. */
  readonly unit?: string;
  /** A count is the total of one period. A level is the latest value. */
  readonly kind: 'count' | 'level';
}

/** A configured association, not permission to read a metric or award credit. */
export interface PoMeasurementMetricRef {
  readonly sourceId: string;
  readonly metricId: string;
}

/** Stable objective identity. Keep the revision separate when checking for drift. */
export interface PoMeasurementObjectiveRef {
  readonly ownerType: PoMeasurementRequest['ownerType'];
  readonly ownerId: string;
  readonly objectiveId: string;
}

export interface PoMeasurementRequest {
  /** Objective-specific providers must refuse requests without their approved target. */
  readonly objectiveId?: string;
  readonly metricId: string;
  readonly ownerType: 'organization' | 'workspace' | 'position';
  readonly ownerId: string;
  /** What the objective measures in. Answer unavailable when the number is in another unit. */
  readonly unit: string;
  /** The period to measure, in milliseconds. The end is not included. */
  readonly start: number;
  readonly end: number;
}

/** Missing or refused is unavailable. Never report it as zero. */
export type PoMeasurement =
  | {
      readonly state: 'known';
      readonly amount: number;
      /** Entered values were typed by a person, so they count only after someone confirms them. */
      readonly proof: 'measured' | 'entered';
      /** Names this measurement of a level, such as its date. The same name is never recorded twice. */
      readonly reference: string;
    }
  | { readonly state: 'unavailable' };

/** A plugin that reads numbers from the system that owns them. Check sign-in and access on every read. */
export interface PoMeasurementSource {
  readonly id: string;
  readonly title: string;
  readonly metrics: readonly PoMeasurementMetric[];
  read(request: PoMeasurementRequest, signal: AbortSignal): Promise<PoMeasurement>;
}

export interface PoMeasurementSourcesService {
  /** Nothing is read until the owner shares a metric with an objective. */
  register(source: PoMeasurementSource): { changed(): void; dispose(): void };
}

export const PO_MEASUREMENT_SOURCE_SERVICE = 'po/measurement-source';

export const PO_MEASUREMENT_SOURCE_CONTRACT = defineServiceContract<PoMeasurementSourcesService>()(
  PO_MEASUREMENT_SOURCE_SERVICE,
  {
    scope: 'host',
    description:
      'Register a source of measured numbers for objectives. The owner approves each number it may share. Guide: help-how-to-create-plugin.',
  },
);
