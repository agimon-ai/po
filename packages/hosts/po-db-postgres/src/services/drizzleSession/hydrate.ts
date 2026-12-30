import type { DbValue } from '@agimon-ai/po-contract/db';
import * as drizzleOrm from 'drizzle-orm';

/** Drizzle's selected-field list. */
export type SelectedFields = Parameters<MapResultRow>[0];

type MapResultRow = (
  columns: readonly { readonly path: readonly string[]; readonly field: unknown }[],
  row: readonly unknown[],
  joinsNotNullableMap: Record<string, boolean> | undefined,
) => unknown;

/**
 * Drizzle's own positional row hydrator. It is exported at runtime but marked internal in the typings, and every
 * driver in drizzle-orm uses it, so reuse it instead of copying it.
 */
export const mapResultRow = (drizzleOrm as unknown as { readonly mapResultRow: MapResultRow }).mapResultRow;

/** Drizzle params are `unknown`; the adapter decides how each value binds. */
export const toDbValues = (params: readonly unknown[]): DbValue[] => params as DbValue[];
