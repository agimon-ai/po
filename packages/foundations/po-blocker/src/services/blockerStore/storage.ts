import type { BlockerModel } from './model';

type Tables = BlockerModel['sqlite'];
export type BlockerSchema = { [K in keyof Tables]: Tables[K]['$inferSelect'] };
