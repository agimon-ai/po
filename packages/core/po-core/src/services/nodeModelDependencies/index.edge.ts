import type {
  HeadlessModelDependencies,
  HeadlessSessionHostOptions,
} from '../../systems/main/types/headlessSessionHost';
import type { NodeModelDependencyOverrides } from './type';

export type { HostModelRuntime, NodeModelDependencyOverrides } from './type';

export async function createNodeModelDependencies(
  _options: HeadlessSessionHostOptions,
  _overrides: NodeModelDependencyOverrides = {},
): Promise<HeadlessModelDependencies> {
  throw new Error('No Node model dependencies on the edge: pass modelDependencies.');
}
